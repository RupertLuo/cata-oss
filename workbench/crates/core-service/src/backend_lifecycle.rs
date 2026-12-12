//! Starts and stops the backend Runtime connection and its dependent services.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use catalyst_codex_runtime_client::{
    ClientError, CodexRuntimeCommand, CodexRuntimeProcess, CodexRuntimeSession, ProcessGuard,
    RuntimeRequestObserver, SessionConfig, SessionError,
};
use catalyst_local_api::{
    AccountAuthoritySource, AccountSnapshot, BootstrapSnapshot, ProductSnapshot, ProductState,
    RuntimeSnapshot,
};
use catalyst_protocol::{AccountAccessState, AccountStatusResponse};
use thiserror::Error;

use crate::ProductAccountAuthorityMode;
use crate::account_session_lifecycle::AccountSessionLifecycle;
use crate::startup_progress::{StartupProgress, StartupStage};
#[cfg(target_os = "windows")]
use crate::windows_sandbox::{WindowsSandboxBootstrapOutcome, prepare_windows_sandbox};
use crate::{
    AccountAuthorityError, AccountAuthorityStore, StoredAccountAuthority, StoredProductAccountState,
};
use crate::{
    ConversationWorkspaceStore, LocalBackendCommandPort, SqliteTelemetry, TelemetryPort,
    UsageOutbox, map_account_resource,
};
use crate::{CodexConversationRuntime, current_architecture, current_platform};

const AUTH_SERVER_UNAVAILABLE_CODE: &str = "auth_server_unavailable";
const AUTH_REQUIRED_CODE: &str = "auth_required";
const ACCOUNT_REVOKED_CODE: &str = "account_revoked";

pub struct LocalBackendService {
    runtime: CodexConversationRuntime,
    process: ProcessGuard,
    state: ProductState,
    account: AccountSnapshot,
    command_port: Arc<LocalBackendCommandPort>,
    telemetry: Option<Arc<SqliteTelemetry>>,
    account_session_lifecycle: AccountSessionLifecycle,
}

impl LocalBackendService {
    pub async fn start(executable: PathBuf) -> Result<Self, ServiceError> {
        let command = CodexRuntimeCommand::new(executable)?;
        Self::start_command(command).await
    }

    pub async fn start_command(command: CodexRuntimeCommand) -> Result<Self, ServiceError> {
        Self::start_command_with_projection_cache(command, None).await
    }

    pub(crate) async fn start_command_with_projection_cache(
        command: CodexRuntimeCommand,
        projection_cache: Option<PathBuf>,
    ) -> Result<Self, ServiceError> {
        Self::start_command_with_data_paths(command, projection_cache, None, None).await
    }

    pub(crate) async fn start_command_with_data_paths(
        command: CodexRuntimeCommand,
        projection_cache: Option<PathBuf>,
        conversation_workspace_root: Option<PathBuf>,
        usage_database: Option<PathBuf>,
    ) -> Result<Self, ServiceError> {
        Self::start_command_with_ppt_pro_data_paths(
            command,
            projection_cache,
            conversation_workspace_root,
            usage_database,
            None,
        )
        .await
    }

    pub(crate) async fn start_command_with_ppt_pro_data_paths(
        command: CodexRuntimeCommand,
        projection_cache: Option<PathBuf>,
        conversation_workspace_root: Option<PathBuf>,
        usage_database: Option<PathBuf>,
        ppt_pro_data: Option<(PathBuf, PathBuf)>,
    ) -> Result<Self, ServiceError> {
        Self::start_command_with_ppt_pro_data_paths_and_progress(
            command,
            projection_cache,
            conversation_workspace_root,
            usage_database,
            ppt_pro_data,
            None,
            ProductAccountAuthorityMode::Live,
            &StartupProgress::new(false),
        )
        .await
    }

    #[allow(
        clippy::too_many_arguments,
        reason = "startup keeps data paths, account authority, and progress ownership explicit"
    )]
    pub(crate) async fn start_command_with_ppt_pro_data_paths_and_progress(
        command: CodexRuntimeCommand,
        projection_cache: Option<PathBuf>,
        conversation_workspace_root: Option<PathBuf>,
        usage_database: Option<PathBuf>,
        _ppt_pro_data: Option<(PathBuf, PathBuf)>,
        account_authority_file: Option<PathBuf>,
        product_account_authority: ProductAccountAuthorityMode,
        startup: &StartupProgress,
    ) -> Result<Self, ServiceError> {
        Self::start_command_with_ppt_pro_data_paths_progress_and_observer(
            command,
            projection_cache,
            conversation_workspace_root,
            usage_database,
            _ppt_pro_data,
            account_authority_file,
            product_account_authority,
            startup,
            None,
        )
        .await
    }

    #[allow(
        clippy::too_many_arguments,
        reason = "startup keeps data paths, authority, progress, and request observation explicit"
    )]
    pub(crate) async fn start_command_with_ppt_pro_data_paths_progress_and_observer(
        command: CodexRuntimeCommand,
        projection_cache: Option<PathBuf>,
        conversation_workspace_root: Option<PathBuf>,
        usage_database: Option<PathBuf>,
        _ppt_pro_data: Option<(PathBuf, PathBuf)>,
        account_authority_file: Option<PathBuf>,
        product_account_authority: ProductAccountAuthorityMode,
        startup: &StartupProgress,
        runtime_request_observer: Option<RuntimeRequestObserver>,
    ) -> Result<Self, ServiceError> {
        startup.emit(StartupStage::PreparingData);
        let account_authority_store = account_authority_file.map(AccountAuthorityStore::new);
        let last_account_authority = match account_authority_store.as_ref() {
            Some(store) => Some(store.load()).transpose()?.flatten(),
            None => None,
        };
        startup.emit(StartupStage::AgentRuntimeStarting);
        let process = CodexRuntimeProcess::spawn(command)?;
        let (client, events, guard) = process.connect_with_observer(runtime_request_observer)?;
        startup.emit(StartupStage::AgentRuntimeHandshake);
        let session = match CodexRuntimeSession::initialize(
            client,
            SessionConfig::new(
                env!("CARGO_PKG_VERSION"),
                current_platform(),
                current_architecture(),
                vec!["nativeCodexThreads".to_string()],
            ),
        )
        .await
        {
            Ok(session) => session,
            Err(error) => {
                let primary = ServiceError::from(error);
                return Err(rollback_runtime_startup(guard, primary).await);
            }
        };
        #[cfg(target_os = "windows")]
        startup.emit(StartupStage::SecuritySetup);
        #[cfg(target_os = "windows")]
        match prepare_windows_sandbox(
            &session,
            &events.notifications,
            conversation_workspace_root.as_deref(),
        )
        .await
        {
            WindowsSandboxBootstrapOutcome::Ready => {
                tracing::debug!(code = "windows_sandbox_ready", "Windows sandbox is ready");
            }
            WindowsSandboxBootstrapOutcome::Prepared => {
                tracing::info!(
                    code = "windows_sandbox_prepared",
                    "Windows sandbox was prepared"
                );
            }
            WindowsSandboxBootstrapOutcome::Unavailable(code) => {
                tracing::warn!(
                    code = code.as_str(),
                    "Windows sandbox is unavailable; retaining manual approval fallback"
                );
            }
        }
        startup.emit(StartupStage::AccountSession);
        let status = match product_account_authority {
            ProductAccountAuthorityMode::Live => {
                match recover_startup_account_status(session.account_status().await) {
                    Ok(status) => status,
                    Err(error) => {
                        let primary = ServiceError::from(error);
                        return Err(rollback_runtime_startup(guard, primary).await);
                    }
                }
            }
            #[cfg(feature = "mock-product-account")]
            ProductAccountAuthorityMode::Mock => mock_signed_out_status(),
        };
        let resolved = match resolve_startup_account(
            status,
            account_authority_store.as_ref(),
            last_account_authority.as_ref(),
        ) {
            Ok(resolved) => resolved,
            Err(error) => {
                return Err(rollback_runtime_startup(guard, error).await);
            }
        };
        // Open-source local edition: disable cloud usage outbox and product telemetry completely.
        let _ = &usage_database;
        let usage_outbox: Option<Arc<UsageOutbox>> = None;
        let state = resolved.state;
        let account = resolved.account;
        let status = resolved.status;
        let projection_cache = (!resolved.degraded).then_some(projection_cache).flatten();
        let runtime = CodexConversationRuntime::new_with_resources_and_account_epoch(
            session,
            events,
            projection_cache,
            usage_outbox,
            resolved.authority_epoch,
        );
        // Usage uploading is disabled in the open-source local edition.
        let _ = runtime.usage_uploader();
        let telemetry: Option<Arc<SqliteTelemetry>> = None;
        runtime.set_product_telemetry(None);
        let account_session_lifecycle = AccountSessionLifecycle::default();
        let command_port = match conversation_workspace_root {
            Some(root) => LocalBackendCommandPort::new_with_workspace_store(
                runtime.clone(),
                status,
                ConversationWorkspaceStore::new(root),
            ),
            None => LocalBackendCommandPort::new(runtime.clone(), status),
        }
        .with_telemetry(None)
        .with_account_authority(
            account_authority_store,
            resolved.authority_epoch,
            resolved.degraded,
        )
        .with_account_session_lifecycle(account_session_lifecycle.clone());
        #[cfg(feature = "mock-product-account")]
        let command_port = if product_account_authority == ProductAccountAuthorityMode::Mock {
            command_port.with_mock_product_account()
        } else {
            command_port
        };
        let command_port = Arc::new(command_port);
        Ok(Self {
            runtime,
            process: guard,
            state,
            account,
            command_port,
            telemetry,
            account_session_lifecycle,
        })
    }

    pub fn runtime(&self) -> &CodexConversationRuntime {
        &self.runtime
    }

    pub(crate) fn telemetry(&self) -> Option<Arc<dyn TelemetryPort>> {
        self.telemetry.clone().map(|t| t as Arc<dyn TelemetryPort>)
    }

    pub fn command_port(&self) -> Arc<LocalBackendCommandPort> {
        Arc::clone(&self.command_port)
    }

    pub fn started_with_degraded_account_authority(&self) -> bool {
        self.command_port.started_with_degraded_authority()
    }

    pub(crate) fn active_account_id(&self) -> Option<&str> {
        self.account.account_id()
    }

    pub fn initial_snapshot(&self) -> ProductSnapshot {
        ProductSnapshot::new(
            1,
            self.state,
            self.account.clone(),
            RuntimeSnapshot::ready(
                catalyst_protocol::ProtocolIdentity::pinned().private_protocol_version,
            ),
        )
    }

    pub fn bootstrap_snapshot(&self, service_instance_id: impl Into<String>) -> BootstrapSnapshot {
        BootstrapSnapshot::new(
            service_instance_id,
            self.state,
            catalyst_protocol::ProtocolIdentity::pinned().private_protocol_version,
        )
    }

    pub async fn shutdown(self) -> Result<(), ServiceError> {
        self.account_session_lifecycle.invalidate_all();
        self.runtime.prepare_shutdown().await;
        self.process.shutdown().await?;
        Ok(())
    }
}

async fn rollback_runtime_startup(guard: ProcessGuard, primary: ServiceError) -> ServiceError {
    match guard.shutdown().await {
        Ok(()) => primary,
        Err(cleanup) => {
            // A failed cleanup leaves process-tree ownership unknown. Keep the primary startup
            // failure in diagnostics, but return the cleanup failure as fatal so callers cannot
            // mistake the rollback for a completed release.
            tracing::error!(
                code = "agent_runtime_startup_rollback_failed",
                primary_error = %primary,
                cleanup_error = %cleanup,
                process_ownership = "unknown",
                "Agent Runtime startup failed and its process cleanup also failed"
            );
            ServiceError::Client(cleanup)
        }
    }
}

#[cfg(feature = "mock-product-account")]
fn mock_signed_out_status() -> AccountStatusResponse {
    AccountStatusResponse {
        authenticated: false,
        code: None,
        user: None,
        device_id: None,
        access: None,
        capabilities: Vec::new(),
    }
}

pub fn map_account_snapshot(
    status: AccountStatusResponse,
    account_epoch: u64,
    authority_source: AccountAuthoritySource,
) -> (ProductState, AccountSnapshot) {
    let state = match (status.authenticated, status.access) {
        (true, Some(AccountAccessState::Active)) => ProductState::Ready,
        (true, Some(AccountAccessState::InviteRequired)) => ProductState::InviteRequired,
        _ => ProductState::SignedOut,
    };
    let account = map_account_resource(&status, account_epoch, authority_source);
    (state, account)
}

fn account_service_unavailable(status: &AccountStatusResponse) -> bool {
    if status
        .code
        .as_deref()
        .is_some_and(|code| code.eq_ignore_ascii_case(AUTH_SERVER_UNAVAILABLE_CODE))
    {
        return true;
    }
    false
}

fn recover_startup_account_status(
    result: Result<AccountStatusResponse, SessionError>,
) -> Result<AccountStatusResponse, SessionError> {
    match result {
        Err(SessionError::Transport(
            ClientError::Remote { diagnostic, .. } | ClientError::Overloaded { diagnostic },
        )) if diagnostic
            .code
            .as_deref()
            .is_some_and(|code| code.eq_ignore_ascii_case(AUTH_SERVER_UNAVAILABLE_CODE)) =>
        {
            Ok(AccountStatusResponse {
                authenticated: false,
                code: Some(AUTH_SERVER_UNAVAILABLE_CODE.to_string()),
                user: None,
                device_id: None,
                access: None,
                capabilities: Vec::new(),
            })
        }
        result => result,
    }
}

struct StartupAccountResolution {
    status: AccountStatusResponse,
    state: ProductState,
    account: AccountSnapshot,
    authority_epoch: u64,
    degraded: bool,
}

fn resolve_startup_account(
    status: AccountStatusResponse,
    store: Option<&AccountAuthorityStore>,
    last_known: Option<&StoredAccountAuthority>,
) -> Result<StartupAccountResolution, ServiceError> {
    if account_service_unavailable(&status) {
        let Some(last_known) =
            last_known.filter(|authority| authority.state() == StoredProductAccountState::Active)
        else {
            let authority_epoch = last_known.map_or(0, StoredAccountAuthority::epoch);
            return Ok(StartupAccountResolution {
                status,
                state: ProductState::SignedOut,
                account: AccountSnapshot::signed_out()
                    .with_authority(authority_epoch, AccountAuthoritySource::LastKnownGood),
                authority_epoch,
                degraded: true,
            });
        };
        let account_id = last_known
            .account_id()
            .ok_or(AccountAuthorityError::Invalid)?;
        return Ok(StartupAccountResolution {
            status: AccountStatusResponse {
                authenticated: true,
                code: Some(AUTH_SERVER_UNAVAILABLE_CODE.to_string()),
                user: None,
                device_id: None,
                access: Some(AccountAccessState::Active),
                capabilities: Vec::new(),
            },
            state: ProductState::Degraded,
            account: AccountSnapshot::active_account(account_id)
                .with_authority(last_known.epoch(), AccountAuthoritySource::LastKnownGood),
            authority_epoch: last_known.epoch(),
            degraded: true,
        });
    }

    if let (Some(store), Some(last_known), Some(code)) = (store, last_known, status.code.as_deref())
        && let Some(account_id) = last_known.account_id()
    {
        let terminal = if code.eq_ignore_ascii_case(ACCOUNT_REVOKED_CODE) {
            Some((
                ProductState::Revoked,
                StoredProductAccountState::Revoked,
                AccountSnapshot::revoked(account_id),
            ))
        } else if code.eq_ignore_ascii_case(AUTH_REQUIRED_CODE) {
            match last_known.state() {
                StoredProductAccountState::Active | StoredProductAccountState::Expired => Some((
                    ProductState::Expired,
                    StoredProductAccountState::Expired,
                    AccountSnapshot::expired(account_id),
                )),
                StoredProductAccountState::Revoked => Some((
                    ProductState::Revoked,
                    StoredProductAccountState::Revoked,
                    AccountSnapshot::revoked(account_id),
                )),
                _ => None,
            }
        } else {
            None
        };
        if let Some((state, stored_state, account)) = terminal {
            let epoch = last_known
                .epoch()
                .checked_add(1)
                .ok_or(AccountAuthorityError::Invalid)?;
            let authority = StoredAccountAuthority::verified(
                epoch,
                stored_state,
                Some(account_id.to_owned()),
                current_time_ms()?,
            )?;
            store.publish(&authority)?;
            return Ok(StartupAccountResolution {
                status,
                state,
                account: account.with_authority(epoch, AccountAuthoritySource::Live),
                authority_epoch: epoch,
                degraded: true,
            });
        }
    }

    let authority_epoch = match store {
        Some(store) => {
            let epoch = last_known.map_or(Ok(1), |authority| {
                authority
                    .epoch()
                    .checked_add(1)
                    .ok_or(AccountAuthorityError::Invalid)
            })?;
            let authority =
                StoredAccountAuthority::from_live_status(epoch, &status, current_time_ms()?)?;
            store.publish(&authority)?;
            epoch
        }
        None => 0,
    };
    let (state, account) = map_account_snapshot(
        status.clone(),
        authority_epoch,
        AccountAuthoritySource::Live,
    );
    Ok(StartupAccountResolution {
        status,
        state,
        account,
        authority_epoch,
        degraded: false,
    })
}

fn current_time_ms() -> Result<i64, AccountAuthorityError> {
    let milliseconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| AccountAuthorityError::Invalid)?
        .as_millis();
    i64::try_from(milliseconds).map_err(|_| AccountAuthorityError::Invalid)
}

#[derive(Debug, Error)]
pub enum ServiceError {
    #[error("Agent Runtime process failed")]
    Client(#[from] ClientError),
    #[error("Agent Runtime session failed")]
    Session(#[from] SessionError),
    #[error("Catalyst Product Account service is temporarily unavailable; retry startup later")]
    ProductAccountServiceUnavailable,
    #[error("Product Account authority storage failed")]
    AccountAuthority(#[from] AccountAuthorityError),
}

#[cfg(test)]
fn open_usage_outbox(path: PathBuf) -> Option<Arc<UsageOutbox>> {
    match UsageOutbox::open(&path) {
        Ok(outbox) => Some(Arc::new(outbox)),
        Err(error) => {
            // Opening failed, not an explicit account-session discard. Keep the queue in place
            // across retries; otherwise a transient failure or downgrade deletes pending events.
            let version = migration_support::envelope::read_schema_version(&path).unwrap_or(0);
            let reason = match &error {
                crate::UsageOutboxError::SchemaTooNew(_) => {
                    "数据升级已停止：当前版本不能安全理解用量数据格式，原数据已保留。"
                }
                crate::UsageOutboxError::Migration(
                    migration_support::MigrationError::IntegrityCheckFailed,
                ) => "用量数据暂不可用，原数据已保留；请联系技术支持。",
                crate::UsageOutboxError::Migration(_) => {
                    "数据升级已停止：用量数据升级前备份未完成，原数据已保留；请检查存储空间与访问权限。"
                }
                _ => "用量数据暂不可用，原数据已保留；请重试或联系技术支持。",
            };
            if let Some(root) = path.parent() {
                if let Err(manifest_error) = migration_support::manifest::update_manifest(
                    root,
                    env!("CARGO_PKG_VERSION"),
                    |manifest| {
                        manifest.set_database(
                            "model-usage",
                            version,
                            migration_support::manifest::DatabaseState::Unavailable,
                            Some(reason.to_owned()),
                        );
                    },
                ) {
                    tracing::warn!(error = %manifest_error, "model usage status could not be recorded");
                }
            }
            tracing::warn!(
                code = "usage_outbox_open_failed",
                "model usage is disabled for this process; existing data is preserved"
            );
            None
        }
    }
}

#[cfg(test)]
async fn activate_usage_outbox(outbox: Arc<UsageOutbox>, status: &AccountStatusResponse) {
    let Some((user_id, device_id)) = crate::runtime_adapter::usage_account_identity(status) else {
        // No account identity in this snapshot (startup before sign-in, or a transient
        // account-status blip). Leave the outbox as-is instead of disabling it: disabling here was
        // effectively permanent because re-activation only happened on explicit account commands,
        // so a single blip silenced usage reporting forever. Genuine sign-out / account change
        // still clears and deactivates via clear_model_usage_session.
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

#[cfg(test)]
mod service_startup_tests {
    use super::{open_usage_outbox, recover_startup_account_status, resolve_startup_account};
    use crate::{
        AccountAuthorityStore, StoredAccountAuthority, StoredProductAccountState, UsageOutbox,
    };
    use catalyst_codex_runtime_client::{ClientError, RemoteErrorDiagnostic, SessionError};
    use catalyst_local_api::{AccountAuthoritySource, ProductState};
    use catalyst_protocol::{
        AccountAccessState, AccountRoleSnapshot, AccountStatusResponse, AccountUserSnapshot,
    };

    fn account_status(code: Option<&str>) -> AccountStatusResponse {
        AccountStatusResponse {
            authenticated: false,
            code: code.map(str::to_owned),
            user: None,
            device_id: None,
            access: None,
            capabilities: Vec::new(),
        }
    }

    #[test]
    fn remote_auth_outage_becomes_a_degraded_startup_status() {
        let error = SessionError::Transport(ClientError::Remote {
            rpc_code: -32000,
            diagnostic: RemoteErrorDiagnostic {
                outcome_unknown: false,
                code: Some("AUTH_SERVER_UNAVAILABLE".to_string()),
                message: None,
                action: None,
            },
        });

        let status = recover_startup_account_status(Err(error)).unwrap();

        assert!(!status.authenticated);
        assert_eq!(status.code.as_deref(), Some("auth_server_unavailable"));
    }

    #[test]
    fn authentication_service_outage_without_lkg_starts_signed_out_and_degraded() {
        for code in ["AUTH_SERVER_UNAVAILABLE", "Auth_Server_Unavailable"] {
            let resolved = resolve_startup_account(account_status(Some(code)), None, None).unwrap();
            assert_eq!(resolved.state, ProductState::SignedOut);
            assert!(resolved.degraded);
            assert_eq!(resolved.authority_epoch, 0);
            assert_eq!(
                resolved.account.authority_source(),
                AccountAuthoritySource::LastKnownGood
            );
        }

        assert!(resolve_startup_account(account_status(None), None, None).is_ok());
        assert!(resolve_startup_account(account_status(Some("AUTH_REQUIRED")), None, None).is_ok());
    }

    #[test]
    fn outage_with_active_lkg_starts_degraded_without_overwriting_projection() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("product-account-authority-v1.json");
        let store = AccountAuthorityStore::new(path.clone());
        let authority = StoredAccountAuthority::verified(
            9,
            StoredProductAccountState::Active,
            Some("account-a".to_string()),
            1_700_000_000_000,
        )
        .unwrap();
        store.publish(&authority).unwrap();
        let bytes_before = std::fs::read(&path).unwrap();

        let resolved = resolve_startup_account(
            account_status(Some("AUTH_SERVER_UNAVAILABLE")),
            Some(&store),
            Some(&authority),
        )
        .unwrap();

        assert_eq!(resolved.state, ProductState::Degraded);
        assert!(resolved.degraded);
        assert_eq!(resolved.authority_epoch, 9);
        assert_eq!(resolved.account.account_epoch(), 9);
        assert_eq!(
            resolved.account.authority_source(),
            AccountAuthoritySource::LastKnownGood
        );
        assert!(resolved.status.authenticated);
        assert!(resolved.status.user.is_none());
        assert!(resolved.status.capabilities.is_empty());
        assert_eq!(std::fs::read(path).unwrap(), bytes_before);
    }

    #[test]
    fn authoritative_expiry_and_revocation_preserve_owner_without_becoming_signed_out() {
        for (code, previous_state, expected_state, expected_access, expected_stored) in [
            (
                "AUTH_REQUIRED",
                StoredProductAccountState::Active,
                ProductState::Expired,
                "expired",
                StoredProductAccountState::Expired,
            ),
            (
                "ACCOUNT_REVOKED",
                StoredProductAccountState::Active,
                ProductState::Revoked,
                "revoked",
                StoredProductAccountState::Revoked,
            ),
            (
                "AUTH_REQUIRED",
                StoredProductAccountState::Revoked,
                ProductState::Revoked,
                "revoked",
                StoredProductAccountState::Revoked,
            ),
        ] {
            let directory = tempfile::tempdir().unwrap();
            let store = AccountAuthorityStore::new(
                directory.path().join("product-account-authority-v1.json"),
            );
            let previous = StoredAccountAuthority::verified(
                4,
                previous_state,
                Some("account-a".to_string()),
                1_700_000_000_000,
            )
            .unwrap();
            store.publish(&previous).unwrap();

            let resolved =
                resolve_startup_account(account_status(Some(code)), Some(&store), Some(&previous))
                    .unwrap();

            assert_eq!(resolved.state, expected_state);
            assert!(resolved.degraded);
            let account = serde_json::to_value(resolved.account).unwrap();
            assert_eq!(account["access"], expected_access);
            assert_eq!(account["accountId"], "account-a");
            assert_eq!(account["accountEpoch"], 5);
            assert_eq!(store.load().unwrap().unwrap().state(), expected_stored);
        }
    }

    #[test]
    fn live_active_status_is_published_before_becoming_ready() {
        let directory = tempfile::tempdir().unwrap();
        let store =
            AccountAuthorityStore::new(directory.path().join("product-account-authority-v1.json"));
        let status = AccountStatusResponse {
            authenticated: true,
            code: None,
            user: Some(AccountUserSnapshot {
                id: "account-a".to_string(),
                email: "private@example.com".to_string(),
                name: "Private".to_string(),
                role: AccountRoleSnapshot::User,
            }),
            device_id: Some("device-a".to_string()),
            access: Some(AccountAccessState::Active),
            capabilities: vec!["paid".to_string()],
        };

        let resolved = resolve_startup_account(status, Some(&store), None).unwrap();
        let stored = store.load().unwrap().unwrap();

        assert_eq!(resolved.state, ProductState::Ready);
        assert!(!resolved.degraded);
        assert_eq!(stored.state(), StoredProductAccountState::Active);
        assert_eq!(stored.account_id(), Some("account-a"));
        assert_eq!(stored.epoch(), 1);
        assert_eq!(resolved.account.account_epoch(), 1);
        assert_eq!(
            resolved.account.authority_source(),
            AccountAuthoritySource::Live
        );
    }

    #[tokio::test]
    async fn failed_usage_activation_preserves_pending_events_for_reopen() {
        use catalyst_codex_runtime_client::{UsageClientPlatform, UsageEvent};
        use std::sync::Arc;

        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("model-usage-v1.sqlite3");
        let outbox = Arc::new(UsageOutbox::open(&path).unwrap());
        let identity = outbox.installation_id().to_owned();
        outbox.activate_session("account-a", "old-device").unwrap();
        let event = UsageEvent {
            schema_version: 1,
            event_id: "00000000-0000-4000-8000-000000000991".into(),
            occurred_at: chrono::Utc::now().to_rfc3339(),
            installation_id: identity.clone(),
            client_platform: UsageClientPlatform::MacosArm64,
            desktop_version: "0.0.0".into(),
            provider_id: "fixture".into(),
            requested_model_id: "fixture".into(),
            effective_model_id: "fixture".into(),
            input_tokens: 10,
            cached_input_tokens: 2,
            uncached_input_tokens: 8,
            output_tokens: 3,
            reasoning_output_tokens: 1,
            call_count: None,
            max_call_input_tokens: None,
            max_active_context_tokens: None,
            cache_reset_count: None,
            max_call_gap_ms: None,
            cache_detail_available: None,
            reasoning_detail_available: None,
        };
        assert_eq!(
            outbox.enqueue_event(event.clone(), 100).unwrap(),
            crate::EnqueueOutcome::Inserted
        );
        let connection = rusqlite::Connection::open(&path).unwrap();
        let binding: String = connection
            .query_row(
                "SELECT value FROM usage_metadata WHERE key='session_binding'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        // activate_session uses INSERT OR REPLACE; fail that real statement before commit.
        connection
            .execute_batch(
                "CREATE TRIGGER fail_activation BEFORE INSERT ON usage_metadata
             WHEN NEW.key='session_binding'
             BEGIN SELECT RAISE(ABORT, 'fixture activation failed'); END;",
            )
            .unwrap();
        let status = AccountStatusResponse {
            authenticated: true,
            code: None,
            user: Some(AccountUserSnapshot {
                id: "account-a".into(),
                email: "fixture@example.invalid".into(),
                name: "Fixture".into(),
                role: AccountRoleSnapshot::User,
            }),
            device_id: Some("new-device".into()),
            access: Some(AccountAccessState::Active),
            capabilities: Vec::new(),
        };
        super::activate_usage_outbox(Arc::clone(&outbox), &status).await;
        assert!(!outbox.is_enabled());
        assert!(!UsageOutbox::quarantine_marker_exists(&path));
        assert_eq!(outbox.installation_id(), identity);
        assert_eq!(outbox.pending_count().unwrap(), 1);
        assert_eq!(
            connection
                .query_row(
                    "SELECT value FROM usage_metadata WHERE key='session_binding'",
                    [],
                    |row| row.get::<_, String>(0),
                )
                .unwrap(),
            binding
        );
        assert_eq!(
            connection
                .query_row(
                    "SELECT session_binding FROM usage_events WHERE event_id=?1",
                    [&event.event_id],
                    |row| row.get::<_, String>(0),
                )
                .unwrap(),
            binding
        );
        connection
            .execute_batch("DROP TRIGGER fail_activation;")
            .unwrap();
        drop(connection);
        drop(outbox);

        let reopened = UsageOutbox::open(&path).unwrap();
        assert_eq!(reopened.installation_id(), identity);
        reopened
            .activate_session("account-a", "old-device")
            .unwrap();
        assert_eq!(
            reopened.ready_batch(100).unwrap().unwrap().events,
            vec![event]
        );
        assert!(!UsageOutbox::quarantine_marker_exists(&path));
    }

    #[test]
    fn unavailable_usage_storage_preserves_source_across_repeated_startup_attempts() {
        for future in [false, true] {
            let directory = tempfile::tempdir().unwrap();
            let path = directory.path().join("model-usage-v1.sqlite3");
            if future {
                let connection = rusqlite::Connection::open(&path).unwrap();
                connection.execute_batch("CREATE TABLE future_data(value TEXT); INSERT INTO future_data VALUES('retained'); PRAGMA user_version = 2;").unwrap();
            } else {
                std::fs::write(&path, b"not a sqlite database").unwrap();
            }
            let original = std::fs::read(&path).unwrap();
            for _ in 0..2 {
                assert!(open_usage_outbox(path.clone()).is_none());
                assert_eq!(std::fs::read(&path).unwrap(), original);
                assert!(!UsageOutbox::quarantine_marker_exists(&path));
                assert!(!directory.path().join(".schema-backups").exists());
                let manifest = migration_support::manifest::read_manifest(directory.path())
                    .unwrap()
                    .unwrap();
                let status = &manifest.databases["model-usage"];
                assert_eq!(
                    status.status,
                    migration_support::manifest::DatabaseState::Unavailable
                );
                assert_eq!(status.version, if future { 2 } else { 0 });
                assert!(status.reason.as_ref().unwrap().contains("原数据已保留"));
            }
            // The failure stays optional, and an independently valid outbox still opens.
            assert!(open_usage_outbox(directory.path().join("other.sqlite3")).is_some());
        }
    }
}

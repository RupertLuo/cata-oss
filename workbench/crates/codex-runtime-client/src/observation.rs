use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use tokio::sync::mpsc;

const MAX_DIAGNOSTIC_COUNT: u64 = 9_007_199_254_740_991;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RuntimeRequestOperation {
    Initialize,
    DesktopHandshake,
    AccountStatus,
    AccountLogin,
    AccountRegister,
    AccountRecovery,
    AccountRedeem,
    AccountLogout,
    AccountUsage,
    ProviderList,
    ScheduleParse,
    ModelAnalysis,
    CredentialList,
    CredentialStore,
    CredentialRevalidate,
    CredentialDelete,
    ArtifactList,
    ArtifactContent,
    CapabilityCatalog,
    CapabilityPrewarm,
    ThreadList,
    ThreadStart,
    ThreadRead,
    ThreadResume,
    ThreadMutation,
    TurnStart,
    TurnSteer,
    TurnInterrupt,
    ProjectList,
    ProjectMutation,
    TaskList,
    TaskMutation,
    PlacementRead,
    PlacementList,
    PlacementMutation,
    FileList,
    FileInvalidationRead,
    IntegrationRead,
    IntegrationMutation,
    UsageSubmit,
    WindowsSandboxReadiness,
    WindowsSandboxSetup,
}

impl RuntimeRequestOperation {
    pub(crate) fn from_method(method: &str) -> Option<Self> {
        Some(match method {
            "initialize" => Self::Initialize,
            "catalyst/desktop/handshake" => Self::DesktopHandshake,
            "catalyst/account/status" => Self::AccountStatus,
            "catalyst/account/login" | "catalyst/account/loginV2" => Self::AccountLogin,
            "catalyst/account/register"
            | "catalyst/account/registerStart"
            | "catalyst/account/registerVerify" => Self::AccountRegister,
            "catalyst/account/passwordResetStart" | "catalyst/account/passwordResetComplete" => {
                Self::AccountRecovery
            }
            "catalyst/account/redeem" => Self::AccountRedeem,
            "catalyst/account/logout" => Self::AccountLogout,
            "account/rateLimits/read" | "account/usage/read" => Self::AccountUsage,
            "catalyst/provider/list" => Self::ProviderList,
            "catalyst/schedule/parse" => Self::ScheduleParse,
            "catalyst/model/analyze" => Self::ModelAnalysis,
            "catalyst/credential/list" => Self::CredentialList,
            "catalyst/credential/store" => Self::CredentialStore,
            "catalyst/credential/revalidate" => Self::CredentialRevalidate,
            "catalyst/credential/delete" => Self::CredentialDelete,
            "catalyst/artifact/list" => Self::ArtifactList,
            "catalyst/artifact/content" => Self::ArtifactContent,
            "catalyst/capabilities/catalog/list" | "permissionProfile/list" => {
                Self::CapabilityCatalog
            }
            "catalyst/capabilities/prewarm" => Self::CapabilityPrewarm,
            "thread/list" | "catalyst/thread-metadata/list" => Self::ThreadList,
            "thread/start" | "catalyst/automation/thread/start" => Self::ThreadStart,
            "thread/read" => Self::ThreadRead,
            "thread/resume" => Self::ThreadResume,
            "thread/delete"
            | "thread/compact/start"
            | "thread/name/set"
            | "thread/settings/update"
            | "catalyst/thread-metadata/pin/update"
            | "thread/archive"
            | "thread/unarchive"
            | "thread/fork"
            | "thread/rollback" => Self::ThreadMutation,
            "catalyst/turn/start" => Self::TurnStart,
            "turn/steer" => Self::TurnSteer,
            "turn/interrupt" => Self::TurnInterrupt,
            "catalyst/project/list" => Self::ProjectList,
            "catalyst/project/open" | "catalyst/project/remove" => Self::ProjectMutation,
            "catalyst/task/list" => Self::TaskList,
            "catalyst/task/create"
            | "catalyst/task/rename"
            | "catalyst/task/move"
            | "catalyst/task/archive" => Self::TaskMutation,
            "catalyst/placement/read" => Self::PlacementRead,
            "catalyst/placement/list" => Self::PlacementList,
            "catalyst/placement/move" => Self::PlacementMutation,
            "catalyst/file/list" | "fuzzyFileSearch" => Self::FileList,
            "catalyst/file/invalidation/read" => Self::FileInvalidationRead,
            "catalyst/quickstarts/list"
            | "catalyst/turn-inputs/list"
            | "catalyst/skills/thread/defaults/read"
            | "catalyst/plugins/catalog/list"
            | "catalyst/plugins/thread/grants/read"
            | "plugin/list"
            | "mcpServerStatus/list"
            | "config/read" => Self::IntegrationRead,
            "catalyst/skills/thread/defaults/update"
            | "catalyst/plugins/thread/grants/update"
            | "skills/config/write"
            | "config/batchWrite"
            | "config/value/write"
            | "config/mcpServer/reload"
            | "plugin/install"
            | "plugin/uninstall"
            | "mcpServer/oauth/login" => Self::IntegrationMutation,
            "catalyst/usage/events/submit" => Self::UsageSubmit,
            "windowsSandbox/readiness" => Self::WindowsSandboxReadiness,
            "windowsSandbox/setupStart" => Self::WindowsSandboxSetup,
            _ => return None,
        })
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RuntimeRequestResult {
    Ok,
    Closed,
    Protocol,
    OutputLimitExceeded,
    Timeout,
    Overloaded,
    LocalAdmissionLimited,
    Remote,
    Unavailable,
    CallerDetached,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum RuntimeRequestObservation {
    Started {
        sequence: u64,
        runtime_request_id: i64,
        parent_operation_id: Option<String>,
        operation: RuntimeRequestOperation,
    },
    Terminal {
        sequence: u64,
        runtime_request_id: i64,
        parent_operation_id: Option<String>,
        operation: RuntimeRequestOperation,
        result: RuntimeRequestResult,
        duration_ms: u64,
    },
    ExportCut {
        export_id: String,
        final_sequence: u64,
        loss: RuntimeRequestLossSnapshot,
    },
}

#[derive(Clone)]
pub struct RuntimeRequestObserver {
    sender: mpsc::Sender<RuntimeRequestObservation>,
    emission: Arc<Mutex<RuntimeRequestEmission>>,
    loss: Arc<RuntimeRequestLossCounters>,
    parent_operation_id: fn() -> Option<String>,
}

#[derive(Default)]
struct RuntimeRequestEmission {
    sequence: u64,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct RuntimeRequestLossSnapshot {
    pub accepted: u64,
    pub forwarded: u64,
    pub dropped: u64,
    pub rejected: u64,
}

#[derive(Clone)]
pub struct RuntimeRequestLossReader {
    counters: Arc<RuntimeRequestLossCounters>,
}

#[derive(Default)]
struct RuntimeRequestLossCounters {
    accepted: AtomicU64,
    forwarded: AtomicU64,
    dropped: AtomicU64,
    rejected: AtomicU64,
}

impl RuntimeRequestObserver {
    pub fn new(sender: mpsc::Sender<RuntimeRequestObservation>) -> Self {
        Self {
            sender,
            emission: Arc::new(Mutex::new(RuntimeRequestEmission::default())),
            loss: Arc::new(RuntimeRequestLossCounters::default()),
            parent_operation_id: no_parent_operation_id,
        }
    }

    pub fn with_parent_operation_id_provider(mut self, provider: fn() -> Option<String>) -> Self {
        self.parent_operation_id = provider;
        self
    }

    pub(crate) fn parent_operation_id(&self) -> Option<String> {
        (self.parent_operation_id)()
    }

    pub fn loss_reader(&self) -> RuntimeRequestLossReader {
        RuntimeRequestLossReader {
            counters: self.loss.clone(),
        }
    }

    pub async fn export_cut(&self, export_id: String) -> Result<(), ()> {
        let permit = self.sender.reserve().await.map_err(|_| ())?;
        let emission = self
            .emission
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        permit.send(RuntimeRequestObservation::ExportCut {
            export_id,
            final_sequence: emission.sequence,
            loss: self.loss_reader().snapshot(),
        });
        Ok(())
    }

    pub(crate) fn observe(&self, observation: impl FnOnce(u64) -> RuntimeRequestObservation) {
        let mut emission = self
            .emission
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        emission.sequence = emission
            .sequence
            .saturating_add(1)
            .min(MAX_DIAGNOSTIC_COUNT);
        let observation = observation(emission.sequence);
        saturating_increment(&self.loss.accepted);
        match self.sender.try_reserve() {
            Ok(permit) => {
                saturating_increment(&self.loss.forwarded);
                permit.send(observation);
            }
            Err(mpsc::error::TrySendError::Full(())) => {
                saturating_increment(&self.loss.dropped);
            }
            Err(mpsc::error::TrySendError::Closed(())) => {
                saturating_increment(&self.loss.rejected);
            }
        }
    }
}

fn no_parent_operation_id() -> Option<String> {
    None
}

impl RuntimeRequestLossReader {
    pub fn snapshot(&self) -> RuntimeRequestLossSnapshot {
        RuntimeRequestLossSnapshot {
            accepted: self.counters.accepted.load(Ordering::Relaxed),
            forwarded: self.counters.forwarded.load(Ordering::Relaxed),
            dropped: self.counters.dropped.load(Ordering::Relaxed),
            rejected: self.counters.rejected.load(Ordering::Relaxed),
        }
    }
}

fn saturating_increment(counter: &AtomicU64) {
    let _ = counter.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |value| {
        Some(value.saturating_add(1).min(MAX_DIAGNOSTIC_COUNT))
    });
}

#[cfg(test)]
mod tests {
    use super::{
        RuntimeRequestLossSnapshot, RuntimeRequestObservation, RuntimeRequestObserver,
        RuntimeRequestOperation,
    };

    fn observation(sequence: u64) -> RuntimeRequestObservation {
        RuntimeRequestObservation::Started {
            sequence,
            runtime_request_id: sequence as i64,
            parent_operation_id: None,
            operation: RuntimeRequestOperation::ThreadRead,
        }
    }

    #[test]
    fn observer_counts_forwarded_dropped_and_rejected_without_blocking() {
        let (sender, mut receiver) = tokio::sync::mpsc::channel(1);
        let observer = RuntimeRequestObserver::new(sender);
        let loss = observer.loss_reader();

        observer.observe(observation);
        observer.observe(observation);
        assert!(matches!(
            receiver.try_recv().unwrap(),
            RuntimeRequestObservation::Started { sequence: 1, .. }
        ));
        drop(receiver);
        observer.observe(observation);

        assert_eq!(
            loss.snapshot(),
            RuntimeRequestLossSnapshot {
                accepted: 3,
                forwarded: 1,
                dropped: 1,
                rejected: 1,
            }
        );
    }

    #[test]
    fn password_reset_uses_distinct_account_recovery_observation() {
        for method in [
            "catalyst/account/passwordResetStart",
            "catalyst/account/passwordResetComplete",
        ] {
            assert_eq!(
                format!(
                    "{:?}",
                    RuntimeRequestOperation::from_method(method).unwrap()
                ),
                "AccountRecovery",
                "{method}",
            );
        }
        for method in [
            "catalyst/account/register",
            "catalyst/account/registerStart",
            "catalyst/account/registerVerify",
        ] {
            assert_eq!(
                RuntimeRequestOperation::from_method(method),
                Some(RuntimeRequestOperation::AccountRegister),
                "{method}",
            );
        }
    }

    #[tokio::test]
    async fn export_cut_freezes_sequence_and_counters_after_prior_observations() {
        let (sender, mut receiver) = tokio::sync::mpsc::channel(2);
        let observer = RuntimeRequestObserver::new(sender);
        observer.observe(observation);
        observer
            .export_cut("00000000-0000-4000-8000-000000000001".to_owned())
            .await
            .unwrap();

        assert!(matches!(
            receiver.recv().await.unwrap(),
            RuntimeRequestObservation::Started { sequence: 1, .. }
        ));
        assert_eq!(
            receiver.recv().await.unwrap(),
            RuntimeRequestObservation::ExportCut {
                export_id: "00000000-0000-4000-8000-000000000001".to_owned(),
                final_sequence: 1,
                loss: RuntimeRequestLossSnapshot {
                    accepted: 1,
                    forwarded: 1,
                    dropped: 0,
                    rejected: 0,
                },
            }
        );
    }
}

// Adapts Runtime request observations into bounded Local API diagnostic frames and export cuts.
// The composition root retains the relay task and owns its shutdown ordering.

use std::sync::atomic::{AtomicU64, Ordering};

use catalyst_codex_runtime_client::{
    RuntimeRequestLossReader, RuntimeRequestObservation, RuntimeRequestObserver,
    RuntimeRequestOperation, RuntimeRequestResult,
};
use catalyst_local_api::{
    DiagnosticQueueLoss, StdioDiagnosticEvent, StdioDiagnosticOperation, StdioDiagnosticRelayEvent,
    StdioDiagnosticResult,
};

use super::Transport;

const RUNTIME_DIAGNOSTIC_CHANNEL_CAPACITY: usize = 128;
const MAX_DIAGNOSTIC_COUNT: u64 = 9_007_199_254_740_991;

#[derive(Default)]
struct RuntimeRelayLossCounters {
    accepted: AtomicU64,
    forwarded: AtomicU64,
    dropped: AtomicU64,
    rejected: AtomicU64,
}

impl RuntimeRelayLossCounters {
    fn snapshot(&self) -> DiagnosticQueueLoss {
        DiagnosticQueueLoss {
            accepted: self.accepted.load(Ordering::Relaxed),
            forwarded: self.forwarded.load(Ordering::Relaxed),
            dropped: self.dropped.load(Ordering::Relaxed),
            rejected: self.rejected.load(Ordering::Relaxed),
        }
    }
}

pub(super) fn runtime_request_observer(
    transport: Transport,
) -> (
    Option<RuntimeRequestObserver>,
    Option<tokio::sync::mpsc::Receiver<RuntimeRequestObservation>>,
    Option<RuntimeRequestLossReader>,
) {
    if transport != Transport::Stdio {
        return (None, None, None);
    }
    let (sender, receiver) = tokio::sync::mpsc::channel(RUNTIME_DIAGNOSTIC_CHANNEL_CAPACITY);
    let observer = RuntimeRequestObserver::new(sender).with_parent_operation_id_provider(
        catalyst_local_api::current_stdio_diagnostic_operation_id,
    );
    let loss = observer.loss_reader();
    (Some(observer), Some(receiver), Some(loss))
}

type RuntimeDiagnostics = (
    Option<tokio::sync::mpsc::Receiver<StdioDiagnosticRelayEvent>>,
    Option<tokio::sync::mpsc::Sender<String>>,
    Option<tokio::task::JoinHandle<()>>,
);

pub(super) fn runtime_diagnostics(
    observations: Option<tokio::sync::mpsc::Receiver<RuntimeRequestObservation>>,
    observer_loss: Option<RuntimeRequestLossReader>,
    observer: Option<RuntimeRequestObserver>,
) -> RuntimeDiagnostics {
    let (Some(mut observations), Some(observer_loss), Some(observer)) =
        (observations, observer_loss, observer)
    else {
        return (None, None, None);
    };
    let (sender, receiver) = tokio::sync::mpsc::channel(RUNTIME_DIAGNOSTIC_CHANNEL_CAPACITY);
    let (export_sender, mut export_receiver) = tokio::sync::mpsc::channel(1);
    let relay_loss = RuntimeRelayLossCounters::default();
    let export_task = tokio::spawn(async move {
        while let Some(export_id) = export_receiver.recv().await {
            if observer.export_cut(export_id).await.is_err() {
                break;
            }
        }
    });
    let task = tokio::spawn(async move {
        while let Some(observation) = observations.recv().await {
            match observation {
                RuntimeRequestObservation::ExportCut {
                    export_id,
                    final_sequence,
                    loss,
                } => {
                    if sender
                        .send(StdioDiagnosticRelayEvent::export_cut(
                            export_id,
                            final_sequence,
                            DiagnosticQueueLoss {
                                accepted: loss.accepted,
                                forwarded: loss.forwarded,
                                dropped: loss.dropped,
                                rejected: loss.rejected,
                            },
                            relay_loss.snapshot(),
                        ))
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
                observation => {
                    if !try_forward_runtime_diagnostic(
                        &sender,
                        &relay_loss,
                        &observer_loss,
                        observation,
                    ) {
                        break;
                    }
                }
            }
        }
        export_task.abort();
        let _ = export_task.await;
    });
    (Some(receiver), Some(export_sender), Some(task))
}

fn try_forward_runtime_diagnostic(
    sender: &tokio::sync::mpsc::Sender<StdioDiagnosticRelayEvent>,
    relay_loss: &RuntimeRelayLossCounters,
    observer_loss: &RuntimeRequestLossReader,
    observation: RuntimeRequestObservation,
) -> bool {
    saturating_increment(&relay_loss.accepted);
    let event = match observation {
        RuntimeRequestObservation::Started {
            sequence,
            runtime_request_id,
            parent_operation_id,
            operation,
        } => StdioDiagnosticEvent::agent_runtime_started(
            sequence,
            runtime_request_id,
            parent_operation_id,
            map_runtime_operation(operation),
        ),
        RuntimeRequestObservation::Terminal {
            sequence,
            runtime_request_id,
            parent_operation_id,
            operation,
            result,
            duration_ms,
        } => StdioDiagnosticEvent::agent_runtime_terminal(
            sequence,
            runtime_request_id,
            parent_operation_id,
            map_runtime_operation(operation),
            map_runtime_result(result),
            duration_ms,
        ),
        RuntimeRequestObservation::ExportCut { .. } => return false,
    };
    match sender.try_reserve() {
        Ok(permit) => {
            saturating_increment(&relay_loss.forwarded);
            let upstream = observer_loss.snapshot();
            permit.send(StdioDiagnosticRelayEvent::agent_runtime(
                event,
                DiagnosticQueueLoss {
                    accepted: upstream.accepted,
                    forwarded: upstream.forwarded,
                    dropped: upstream.dropped,
                    rejected: upstream.rejected,
                },
                relay_loss.snapshot(),
            ));
            true
        }
        Err(tokio::sync::mpsc::error::TrySendError::Full(())) => {
            saturating_increment(&relay_loss.dropped);
            true
        }
        Err(tokio::sync::mpsc::error::TrySendError::Closed(())) => {
            saturating_increment(&relay_loss.rejected);
            false
        }
    }
}

fn saturating_increment(counter: &AtomicU64) {
    let _ = counter.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |value| {
        Some(value.saturating_add(1).min(MAX_DIAGNOSTIC_COUNT))
    });
}

fn map_runtime_operation(operation: RuntimeRequestOperation) -> StdioDiagnosticOperation {
    match operation {
        RuntimeRequestOperation::Initialize => StdioDiagnosticOperation::AgentRuntimeInitialize,
        RuntimeRequestOperation::DesktopHandshake => {
            StdioDiagnosticOperation::AgentRuntimeDesktopHandshake
        }
        RuntimeRequestOperation::AccountStatus => {
            StdioDiagnosticOperation::AgentRuntimeAccountStatus
        }
        RuntimeRequestOperation::AccountLogin => StdioDiagnosticOperation::AgentRuntimeAccountLogin,
        RuntimeRequestOperation::AccountRegister => {
            StdioDiagnosticOperation::AgentRuntimeAccountRegister
        }
        RuntimeRequestOperation::AccountRecovery => {
            StdioDiagnosticOperation::AgentRuntimeAccountRecovery
        }
        RuntimeRequestOperation::AccountRedeem => {
            StdioDiagnosticOperation::AgentRuntimeAccountRedeem
        }
        RuntimeRequestOperation::AccountLogout => {
            StdioDiagnosticOperation::AgentRuntimeAccountLogout
        }
        RuntimeRequestOperation::AccountUsage => StdioDiagnosticOperation::AgentRuntimeAccountUsage,
        RuntimeRequestOperation::ProviderList => StdioDiagnosticOperation::AgentRuntimeProviderList,
        RuntimeRequestOperation::ModelAnalysis => {
            StdioDiagnosticOperation::AgentRuntimeModelAnalysis
        }
        RuntimeRequestOperation::ScheduleParse => {
            StdioDiagnosticOperation::AgentRuntimeScheduleParse
        }
        RuntimeRequestOperation::CredentialList => {
            StdioDiagnosticOperation::AgentRuntimeCredentialList
        }
        RuntimeRequestOperation::CredentialStore => {
            StdioDiagnosticOperation::AgentRuntimeCredentialStore
        }
        RuntimeRequestOperation::CredentialRevalidate => {
            StdioDiagnosticOperation::AgentRuntimeCredentialRevalidate
        }
        RuntimeRequestOperation::CredentialDelete => {
            StdioDiagnosticOperation::AgentRuntimeCredentialDelete
        }
        RuntimeRequestOperation::ArtifactList => StdioDiagnosticOperation::AgentRuntimeArtifactList,
        RuntimeRequestOperation::ArtifactContent => {
            StdioDiagnosticOperation::AgentRuntimeArtifactContent
        }
        RuntimeRequestOperation::CapabilityCatalog => {
            StdioDiagnosticOperation::AgentRuntimeCapabilityCatalog
        }
        RuntimeRequestOperation::CapabilityPrewarm => {
            StdioDiagnosticOperation::AgentRuntimeCapabilityPrewarm
        }
        RuntimeRequestOperation::ThreadList => StdioDiagnosticOperation::AgentRuntimeThreadList,
        RuntimeRequestOperation::ThreadStart => StdioDiagnosticOperation::AgentRuntimeThreadStart,
        RuntimeRequestOperation::ThreadRead => StdioDiagnosticOperation::AgentRuntimeThreadRead,
        RuntimeRequestOperation::ThreadResume => StdioDiagnosticOperation::AgentRuntimeThreadResume,
        RuntimeRequestOperation::ThreadMutation => {
            StdioDiagnosticOperation::AgentRuntimeThreadMutation
        }
        RuntimeRequestOperation::TurnStart => StdioDiagnosticOperation::AgentRuntimeTurnStart,
        RuntimeRequestOperation::TurnSteer => StdioDiagnosticOperation::AgentRuntimeTurnSteer,
        RuntimeRequestOperation::TurnInterrupt => {
            StdioDiagnosticOperation::AgentRuntimeTurnInterrupt
        }
        RuntimeRequestOperation::ProjectList => StdioDiagnosticOperation::AgentRuntimeProjectList,
        RuntimeRequestOperation::ProjectMutation => {
            StdioDiagnosticOperation::AgentRuntimeProjectMutation
        }
        RuntimeRequestOperation::TaskList => StdioDiagnosticOperation::AgentRuntimeTaskList,
        RuntimeRequestOperation::TaskMutation => StdioDiagnosticOperation::AgentRuntimeTaskMutation,
        RuntimeRequestOperation::PlacementRead => {
            StdioDiagnosticOperation::AgentRuntimePlacementRead
        }
        RuntimeRequestOperation::PlacementList => {
            StdioDiagnosticOperation::AgentRuntimePlacementList
        }
        RuntimeRequestOperation::PlacementMutation => {
            StdioDiagnosticOperation::AgentRuntimePlacementMutation
        }
        RuntimeRequestOperation::FileList => StdioDiagnosticOperation::AgentRuntimeFileList,
        RuntimeRequestOperation::FileInvalidationRead => {
            StdioDiagnosticOperation::AgentRuntimeFileInvalidationRead
        }
        RuntimeRequestOperation::IntegrationRead => {
            StdioDiagnosticOperation::AgentRuntimeIntegrationRead
        }
        RuntimeRequestOperation::IntegrationMutation => {
            StdioDiagnosticOperation::AgentRuntimeIntegrationMutation
        }
        RuntimeRequestOperation::UsageSubmit => StdioDiagnosticOperation::AgentRuntimeUsageSubmit,
        RuntimeRequestOperation::WindowsSandboxReadiness => {
            StdioDiagnosticOperation::AgentRuntimeWindowsSandboxReadiness
        }
        RuntimeRequestOperation::WindowsSandboxSetup => {
            StdioDiagnosticOperation::AgentRuntimeWindowsSandboxSetup
        }
    }
}

fn map_runtime_result(result: RuntimeRequestResult) -> StdioDiagnosticResult {
    match result {
        RuntimeRequestResult::Ok => StdioDiagnosticResult::Ok,
        RuntimeRequestResult::Closed => StdioDiagnosticResult::Closed,
        RuntimeRequestResult::Protocol => StdioDiagnosticResult::Protocol,
        RuntimeRequestResult::OutputLimitExceeded => StdioDiagnosticResult::Protocol,
        RuntimeRequestResult::Timeout => StdioDiagnosticResult::Timeout,
        RuntimeRequestResult::Overloaded => StdioDiagnosticResult::Overloaded,
        RuntimeRequestResult::LocalAdmissionLimited => StdioDiagnosticResult::Overloaded,
        RuntimeRequestResult::Remote => StdioDiagnosticResult::Remote,
        RuntimeRequestResult::Unavailable => StdioDiagnosticResult::Unavailable,
        RuntimeRequestResult::CallerDetached => StdioDiagnosticResult::CallerDetached,
    }
}

#[cfg(test)]
mod tests {
    use catalyst_codex_runtime_client::{
        RuntimeRequestObservation, RuntimeRequestObserver, RuntimeRequestOperation,
        RuntimeRequestResult,
    };
    use catalyst_local_api::DiagnosticQueueLoss;

    use super::{
        RuntimeRelayLossCounters, map_runtime_operation, runtime_diagnostics,
        try_forward_runtime_diagnostic,
    };

    #[test]
    fn account_recovery_runtime_observation_has_a_distinct_metric_operation() {
        assert_eq!(
            serde_json::to_value(map_runtime_operation(
                RuntimeRequestOperation::AccountRecovery
            ))
            .unwrap(),
            serde_json::json!("agentRuntimeAccountRecovery")
        );
    }

    #[tokio::test]
    async fn runtime_observations_map_through_a_bounded_typed_channel() {
        let (sender, receiver) = tokio::sync::mpsc::channel(1);
        let observer = RuntimeRequestObserver::new(sender.clone());
        let (diagnostics, _export, task) = runtime_diagnostics(
            Some(receiver),
            Some(observer.loss_reader()),
            Some(observer.clone()),
        );
        let mut diagnostics = diagnostics.unwrap();
        sender
            .send(RuntimeRequestObservation::Terminal {
                sequence: 7,
                runtime_request_id: 11,
                parent_operation_id: Some("01234567-89ab-4def-8123-456789abcdef".to_owned()),
                operation: RuntimeRequestOperation::ThreadRead,
                result: RuntimeRequestResult::Timeout,
                duration_ms: 30_000,
            })
            .await
            .unwrap();

        let diagnostic = diagnostics.recv().await.unwrap();
        assert_eq!(
            serde_json::to_value(diagnostic.event()).unwrap(),
            serde_json::json!({
                "component": "agentRuntime",
                "phase": "terminal",
                "sequence": 7,
                "runtimeRequestId": 11,
                "parentOperationId": "01234567-89ab-4def-8123-456789abcdef",
                "operation": "agentRuntimeThreadRead",
                "result": "timeout",
                "durationMs": 30_000,
            })
        );
        assert_eq!(
            diagnostic.runtime_observer_loss(),
            Some(DiagnosticQueueLoss::default())
        );
        assert_eq!(
            diagnostic.runtime_relay_loss(),
            Some(DiagnosticQueueLoss {
                accepted: 1,
                forwarded: 1,
                dropped: 0,
                rejected: 0,
            })
        );
        let task = task.unwrap();
        task.abort();
        let _ = task.await;
    }

    #[tokio::test]
    async fn runtime_export_cut_crosses_observer_and_relay_with_final_counters() {
        let (sender, receiver) = tokio::sync::mpsc::channel(2);
        let observer = RuntimeRequestObserver::new(sender);
        let (diagnostics, export, task) =
            runtime_diagnostics(Some(receiver), Some(observer.loss_reader()), Some(observer));
        export
            .unwrap()
            .send("00000000-0000-4000-8000-000000000001".to_owned())
            .await
            .unwrap();

        let diagnostic = diagnostics.unwrap().recv().await.unwrap();
        assert_eq!(
            diagnostic.export_cut_identity(),
            Some(("00000000-0000-4000-8000-000000000001", 0)),
        );
        assert_eq!(
            diagnostic.runtime_observer_loss(),
            Some(DiagnosticQueueLoss::default())
        );
        assert_eq!(
            diagnostic.runtime_relay_loss(),
            Some(DiagnosticQueueLoss::default())
        );
        task.unwrap().abort();
    }

    #[test]
    fn runtime_relay_counts_full_and_closed_delivery_without_blocking() {
        let (observation_sender, _observations) = tokio::sync::mpsc::channel(1);
        let observer = RuntimeRequestObserver::new(observation_sender);
        let observer_loss = observer.loss_reader();
        let relay_loss = RuntimeRelayLossCounters::default();
        let (sender, mut receiver) = tokio::sync::mpsc::channel(1);
        let observation = |sequence| RuntimeRequestObservation::Terminal {
            sequence,
            runtime_request_id: sequence as i64,
            parent_operation_id: None,
            operation: RuntimeRequestOperation::ThreadRead,
            result: RuntimeRequestResult::Timeout,
            duration_ms: 30_000,
        };

        assert!(try_forward_runtime_diagnostic(
            &sender,
            &relay_loss,
            &observer_loss,
            observation(1),
        ));
        assert!(try_forward_runtime_diagnostic(
            &sender,
            &relay_loss,
            &observer_loss,
            observation(2),
        ));
        let forwarded = receiver.try_recv().unwrap();
        assert_eq!(
            forwarded.runtime_relay_loss(),
            Some(DiagnosticQueueLoss {
                accepted: 1,
                forwarded: 1,
                dropped: 0,
                rejected: 0,
            })
        );
        drop(receiver);
        assert!(!try_forward_runtime_diagnostic(
            &sender,
            &relay_loss,
            &observer_loss,
            observation(3),
        ));
        assert_eq!(
            relay_loss.snapshot(),
            DiagnosticQueueLoss {
                accepted: 3,
                forwarded: 1,
                dropped: 1,
                rejected: 1,
            }
        );
    }
}

mod domain;
mod schedule;
mod store;

pub use domain::{
    AutomationDefinition, AutomationDraft, AutomationId, AutomationRun, AutomationSchedule,
    ExecutionIntentId, ExecutionPhase, FailurePolicy, OverlapPolicy, ProviderModelRef, RunId,
    RunLeaseGuard, RunState, RunTerminalState, RunTerminationIntent, StoredFailureSnapshot,
    ValidatedAutomationDraft, ValidationError,
};
pub use schedule::ValidatedSchedule;
pub use store::{
    AutomationDefinitionPage, AutomationRunPage, AutomationStore, DefinitionMutationIntent,
    DefinitionMutationOutcome, LegacyOwnerBackfill, MutationDeliveryRecovery, StoreError,
};

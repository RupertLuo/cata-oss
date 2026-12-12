//! Borrow the existing desktop-core pipeline ports without adding ownership or a second pipeline.
use super::ports::{TurnCapabilityRequest, TurnSkillPreparation};
use catalyst_desktop_core::application::ports::turn_gateway::NativeTurnAccepted;
use catalyst_desktop_core::application::turn_preflight::{
    AcceptedTurn, PlacementContextResolver, RunMetadataStore, SkillPreparationFuture,
    SkillPreparer, TurnPreflightError, TurnRunSnapshot,
};
use catalyst_desktop_core::domain::placements::ThreadId;
use std::path::PathBuf;

pub(super) struct SubmissionPlacement<'a>(pub &'a (dyn PlacementContextResolver + Send + Sync));
impl PlacementContextResolver for SubmissionPlacement<'_> {
    fn resolve(
        &self,
        thread_id: &ThreadId,
        revision: i64,
    ) -> Result<Option<PathBuf>, TurnPreflightError> {
        self.0.resolve(thread_id, revision)
    }
}
pub(super) struct SubmissionRuns<'a>(pub &'a (dyn RunMetadataStore + Send + Sync));
impl RunMetadataStore for SubmissionRuns<'_> {
    fn accepted(&self, id: &str) -> Result<Option<AcceptedTurn>, TurnPreflightError> {
        self.0.accepted(id)
    }
    fn begin(&self, snapshot: &TurnRunSnapshot) -> Result<(), TurnPreflightError> {
        self.0.begin(snapshot)
    }
    fn accept(
        &self,
        snapshot: &TurnRunSnapshot,
        accepted: &NativeTurnAccepted,
        at: i64,
    ) -> Result<AcceptedTurn, TurnPreflightError> {
        self.0.accept(snapshot, accepted, at)
    }
}
pub(super) struct SubmissionSkills<'a> {
    pub provider: &'a dyn TurnSkillPreparation,
    pub requested: &'a TurnCapabilityRequest,
}
impl SkillPreparer for SubmissionSkills<'_> {
    fn prepare<'a>(&'a self, thread_id: &'a ThreadId) -> SkillPreparationFuture<'a> {
        self.provider.prepare(thread_id, self.requested)
    }
}

use std::collections::{BTreeMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use catalyst_local_api::{
    ApiCommand, ApiCommandPort, ApiCommandResult, CapabilityPrewarmRequest,
    InteractionResponseRequest, ReasoningEffortResource, SkillReferenceResource,
    ThreadModelRequest, TurnAttachmentEntryKindResource, TurnAttachmentKindResource,
    TurnAttachmentResource, TurnStartRequest,
};
use catalyst_projections::TurnState;
use catalyst_protocol::{
    SkillReferenceSnapshot, TurnAttachmentEntryKindSnapshot, TurnAttachmentKindSnapshot,
    TurnAttachmentSnapshot,
};
use thiserror::Error;

use crate::{
    CodexConversationRuntime, ConversationUpdate, InteractionKind, LocalBackendCommandPort,
    RuntimeState,
    product_conversation::{ProductConversationError, ProductThreadStart},
};

// Ids only. A version pinned here cannot survive packaging: publishing a Skill Release rewrites
// every package version to carry the release sequence as semver build metadata — `1.0.7` becomes
// `1.0.7+release.20` — while a source-loaded development tree keeps the manifest version verbatim.
// Prewarm matches (id, version) as exact strings, so the pin resolved in every development run and
// could not match any real release, which is why meeting minutes worked in the tree and failed in
// Preview with nothing but `meeting_skill_unavailable` to show for it.
pub(super) const MEETING_MINUTE_SKILL_ID: &str = "meeting-minute";
pub(super) const DOCUMENTS_SKILL_ID: &str = "documents";

// Slow on purpose: the projection is the fast path and this only has to bound how long a job can
// wait on a turn whose terminal notification never reached it.
const TURN_RECONCILE_INTERVAL: std::time::Duration = std::time::Duration::from_secs(30);

pub type MeetingConversationFuture<T> =
    Pin<Box<dyn Future<Output = Result<T, MeetingConversationError>> + Send + 'static>>;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MeetingConversationStart {
    pub model_id: String,
    pub reasoning_effort: String,
    pub cwd: std::path::PathBuf,
    pub thread_source: String,
    pub activate: bool,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MeetingTurnRequest {
    pub client_request_id: String,
    pub prompt: String,
    pub model_id: String,
    pub reasoning_effort: String,
    pub explicit_skills: Vec<SkillReferenceSnapshot>,
    pub attachments: Vec<TurnAttachmentSnapshot>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum MeetingTurnObservation {
    Completed,
    WaitingForUser,
    Interrupted,
    Failed,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum MeetingTurnState {
    InProgress,
    WaitingForUser,
    Completed,
    Interrupted,
    Failed,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MeetingInteractionSnapshot {
    pub interaction_id: String,
    pub prompt: String,
    pub options: Vec<String>,
    pub created_at_ms: i64,
}

pub trait MeetingConversationPort: Send + Sync {
    fn resolve_skill(
        &self,
        _skill_id: String,
    ) -> MeetingConversationFuture<SkillReferenceSnapshot> {
        Box::pin(async { Err(MeetingConversationError::SkillUnavailable) })
    }
    fn start_thread(&self, request: MeetingConversationStart) -> MeetingConversationFuture<String>;
    fn delete_thread(&self, thread_id: String) -> MeetingConversationFuture<()>;
    fn start_turn(
        &self,
        thread_id: String,
        request: MeetingTurnRequest,
    ) -> MeetingConversationFuture<String>;
    fn observe_turn(
        &self,
        thread_id: String,
        turn_id: String,
    ) -> MeetingConversationFuture<MeetingTurnObservation>;
    fn inspect_turn(
        &self,
        thread_id: String,
        turn_id: String,
    ) -> MeetingConversationFuture<MeetingTurnState>;
    fn wait_for_interaction_resolution(
        &self,
        _thread_id: String,
        _turn_id: String,
    ) -> MeetingConversationFuture<()> {
        Box::pin(std::future::pending())
    }
    fn interrupt_turn(
        &self,
        _thread_id: String,
        _turn_id: String,
    ) -> MeetingConversationFuture<()> {
        Box::pin(async { Err(MeetingConversationError::Runtime) })
    }
    fn pending_interactions(
        &self,
        _thread_id: String,
        _turn_ids: Vec<String>,
    ) -> MeetingConversationFuture<Vec<MeetingInteractionSnapshot>> {
        Box::pin(async { Ok(Vec::new()) })
    }
    fn respond_to_interaction(
        &self,
        _thread_id: String,
        _turn_ids: Vec<String>,
        _interaction_id: String,
        _response: String,
    ) -> MeetingConversationFuture<()> {
        Box::pin(async { Err(MeetingConversationError::InteractionUnavailable) })
    }
}

#[derive(Clone)]
pub struct LocalBackendMeetingConversationPort {
    command_port: Arc<LocalBackendCommandPort>,
    runtime: CodexConversationRuntime,
}

impl LocalBackendMeetingConversationPort {
    pub fn new(command_port: Arc<LocalBackendCommandPort>) -> Self {
        let runtime = command_port.runtime().clone();
        Self {
            command_port,
            runtime,
        }
    }
}

impl MeetingConversationPort for LocalBackendMeetingConversationPort {
    fn resolve_skill(&self, skill_id: String) -> MeetingConversationFuture<SkillReferenceSnapshot> {
        let command_port = Arc::clone(&self.command_port);
        let runtime = self.runtime.clone();
        Box::pin(async move {
            let skill_id = managed_meeting_skill_id(&skill_id)?;
            // The catalog is the only place the deployed version is knowable — see the comment on
            // the id constants for why a compiled-in version cannot be one.
            let catalog = runtime
                .capability_catalog()
                .await
                .map_err(|_| MeetingConversationError::Runtime)?;
            let version = catalog
                .packages
                .into_iter()
                .find(|package| package.id == skill_id)
                .map(|package| package.version)
                .ok_or(MeetingConversationError::SkillUnavailable)?;
            let release = SkillReferenceResource {
                id: skill_id.to_owned(),
                version,
            };
            let result = command_port
                .execute(ApiCommand::CapabilityPrewarm(CapabilityPrewarmRequest {
                    releases: vec![release.clone()],
                }))
                .await
                .map_err(|_| MeetingConversationError::Runtime)?;
            let ApiCommandResult::CapabilityPrewarm(ready) = result else {
                return Err(MeetingConversationError::Runtime);
            };
            // Id alone. The version travelling in `release` came out of the catalog a moment ago,
            // so comparing it back against itself asserts nothing the catalog did not already say,
            // and reinstating a string comparison is exactly what made this unshippable.
            if !ready.ready.iter().any(|entry| entry.id == release.id) {
                return Err(MeetingConversationError::SkillUnavailable);
            }
            Ok(SkillReferenceSnapshot {
                id: release.id,
                version: release.version,
            })
        })
    }

    fn start_thread(&self, request: MeetingConversationStart) -> MeetingConversationFuture<String> {
        let command_port = Arc::clone(&self.command_port);
        Box::pin(async move {
            command_port
                .start_product_thread(ProductThreadStart {
                    model_id: request.model_id,
                    reasoning_effort: request.reasoning_effort,
                    cwd: request.cwd,
                    thread_source: request.thread_source,
                    // Minutes generation runs unattended: it reads the imported audio and
                    // transcripts, drives OfficeCLI over the job workspace, and writes the
                    // deliverables. There is nobody to answer an approval prompt, so a
                    // narrower profile does not make it safer — it makes it stall.
                    permission_profile: ":danger-full-access",
                })
                .await
                .map_err(map_product_conversation_error)
        })
    }

    fn delete_thread(&self, thread_id: String) -> MeetingConversationFuture<()> {
        let command_port = Arc::clone(&self.command_port);
        Box::pin(async move {
            command_port
                .execute(ApiCommand::ThreadDelete { thread_id })
                .await
                .map(|_| ())
                .map_err(|_| MeetingConversationError::Runtime)
        })
    }

    fn start_turn(
        &self,
        thread_id: String,
        request: MeetingTurnRequest,
    ) -> MeetingConversationFuture<String> {
        let command_port = Arc::clone(&self.command_port);
        Box::pin(async move {
            command_port
                .execute(ApiCommand::ThreadModel {
                    thread_id: thread_id.clone(),
                    request: ThreadModelRequest {
                        model: request.model_id,
                        reasoning_effort: None,
                    },
                })
                .await
                .map_err(map_meeting_command_error)?;
            let effort = map_reasoning_effort(&request.reasoning_effort)?;
            let turn = TurnStartRequest::text(request.prompt)
                .with_reasoning_effort(effort)
                .with_explicit_skills(
                    request
                        .explicit_skills
                        .into_iter()
                        .map(|skill| SkillReferenceResource {
                            id: skill.id,
                            version: skill.version,
                        })
                        .collect(),
                );
            let turn = request
                .attachments
                .into_iter()
                .fold(turn, |turn, attachment| {
                    turn.with_internal_attachment(map_turn_attachment(attachment))
                });
            let result = command_port
                .execute(ApiCommand::TurnStart {
                    client_request_id: request.client_request_id,
                    thread_id,
                    request: turn,
                })
                .await
                .map_err(map_meeting_command_error)?;
            let ApiCommandResult::Turn(turn) = result else {
                return Err(MeetingConversationError::Runtime);
            };
            Ok(turn.turn_id)
        })
    }

    fn observe_turn(
        &self,
        thread_id: String,
        turn_id: String,
    ) -> MeetingConversationFuture<MeetingTurnObservation> {
        let runtime = self.runtime.clone();
        Box::pin(async move {
            let mut updates = runtime.subscribe_updates();
            loop {
                match inspect_runtime_turn(&runtime, &thread_id, &turn_id).await? {
                    MeetingTurnState::Completed => {
                        return Ok(MeetingTurnObservation::Completed);
                    }
                    MeetingTurnState::WaitingForUser => {
                        return Ok(MeetingTurnObservation::WaitingForUser);
                    }
                    MeetingTurnState::Interrupted => {
                        return Ok(MeetingTurnObservation::Interrupted);
                    }
                    MeetingTurnState::Failed => return Ok(MeetingTurnObservation::Failed),
                    MeetingTurnState::InProgress => {}
                }
                // Reading the turn out of the projection is what keeps this observer from erasing
                // the streaming item, but it also inherits the projection's failures: a terminal
                // notification the projection could not absorb leaves the turn in progress there
                // forever, and this job would wait on a turn that already ended. Reconcile against
                // upstream on a slow cadence — read-only, so a healthy stream pays nothing but one
                // request per interval and never loses an increment.
                tokio::select! {
                    update = updates.recv() => match update {
                        Ok(ConversationUpdate::StateChanged(RuntimeState::Degraded)) => {
                            return Err(MeetingConversationError::Runtime);
                        }
                        Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                            return Err(MeetingConversationError::Runtime);
                        }
                    },
                    _ = tokio::time::sleep(TURN_RECONCILE_INTERVAL) => {
                        if let Some(observation) =
                            reconcile_turn_observation(&runtime, &thread_id, &turn_id).await
                        {
                            return Ok(observation);
                        }
                    }
                }
            }
        })
    }

    fn inspect_turn(
        &self,
        thread_id: String,
        turn_id: String,
    ) -> MeetingConversationFuture<MeetingTurnState> {
        let runtime = self.runtime.clone();
        Box::pin(async move { inspect_runtime_turn(&runtime, &thread_id, &turn_id).await })
    }

    fn interrupt_turn(&self, thread_id: String, turn_id: String) -> MeetingConversationFuture<()> {
        let command_port = Arc::clone(&self.command_port);
        Box::pin(async move {
            command_port
                .execute(ApiCommand::TurnInterrupt { thread_id, turn_id })
                .await
                .map(|_| ())
                .map_err(|_| MeetingConversationError::Runtime)
        })
    }

    fn wait_for_interaction_resolution(
        &self,
        thread_id: String,
        turn_id: String,
    ) -> MeetingConversationFuture<()> {
        let runtime = self.runtime.clone();
        Box::pin(async move {
            let mut updates = runtime.subscribe_updates();
            loop {
                if runtime.state() == RuntimeState::Degraded {
                    return Err(MeetingConversationError::Runtime);
                }
                let pending = runtime
                    .pending_interactions()
                    .into_iter()
                    .any(|interaction| {
                        interaction.thread_id == thread_id
                            && interaction.turn_id.as_deref() == Some(turn_id.as_str())
                    });
                if !pending {
                    return Ok(());
                }
                match updates.recv().await {
                    Ok(ConversationUpdate::StateChanged(RuntimeState::Degraded)) => {
                        return Err(MeetingConversationError::Runtime);
                    }
                    Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                        return Err(MeetingConversationError::Runtime);
                    }
                }
            }
        })
    }

    fn pending_interactions(
        &self,
        thread_id: String,
        turn_ids: Vec<String>,
    ) -> MeetingConversationFuture<Vec<MeetingInteractionSnapshot>> {
        let runtime = self.runtime.clone();
        Box::pin(async move {
            let turn_ids = turn_ids.into_iter().collect::<HashSet<_>>();
            Ok(runtime
                .pending_interactions()
                .into_iter()
                .filter(|interaction| {
                    interaction.thread_id == thread_id
                        && interaction
                            .turn_id
                            .as_ref()
                            .is_some_and(|turn_id| turn_ids.contains(turn_id))
                        && interaction.kind == InteractionKind::UserInput
                        && interaction.questions.len() == 1
                })
                .map(|interaction| {
                    let question = &interaction.questions[0];
                    MeetingInteractionSnapshot {
                        interaction_id: interaction.id.as_str().to_owned(),
                        prompt: question.question.clone(),
                        options: question
                            .options
                            .iter()
                            .map(|option| option.label.clone())
                            .collect(),
                        created_at_ms: 0,
                    }
                })
                .collect())
        })
    }

    fn respond_to_interaction(
        &self,
        thread_id: String,
        turn_ids: Vec<String>,
        interaction_id: String,
        response: String,
    ) -> MeetingConversationFuture<()> {
        let runtime = self.runtime.clone();
        let command_port = Arc::clone(&self.command_port);
        Box::pin(async move {
            let turn_ids = turn_ids.into_iter().collect::<HashSet<_>>();
            let interaction = runtime
                .pending_interactions()
                .into_iter()
                .find(|interaction| {
                    interaction.id.as_str() == interaction_id
                        && interaction.thread_id == thread_id
                        && interaction
                            .turn_id
                            .as_ref()
                            .is_some_and(|turn_id| turn_ids.contains(turn_id))
                        && interaction.kind == InteractionKind::UserInput
                        && interaction.questions.len() == 1
                })
                .ok_or(MeetingConversationError::InteractionUnavailable)?;
            command_port
                .execute(ApiCommand::InteractionRespond {
                    interaction_id: interaction.id.as_str().to_owned(),
                    response: InteractionResponseRequest::UserInput {
                        answers: BTreeMap::from([(
                            interaction.questions[0].id.clone(),
                            vec![response],
                        )]),
                    },
                })
                .await
                .map_err(|_| MeetingConversationError::Runtime)?;
            Ok(())
        })
    }
}

async fn inspect_runtime_turn(
    runtime: &CodexConversationRuntime,
    thread_id: &str,
    turn_id: &str,
) -> Result<MeetingTurnState, MeetingConversationError> {
    if runtime.state() == RuntimeState::Degraded {
        return Err(MeetingConversationError::Runtime);
    }
    if runtime
        .pending_interactions()
        .into_iter()
        .any(|interaction| {
            interaction.thread_id == thread_id && interaction.turn_id.as_deref() == Some(turn_id)
        })
    {
        return Ok(MeetingTurnState::WaitingForUser);
    }
    // The incremental projection is the live authority while a turn streams: chat notifications
    // fold into it item by item. `read_thread` replaces that record wholesale with the upstream
    // snapshot, which does not carry the item currently streaming. This observer runs once per
    // conversation update, so polling it that way erased the in-flight item and left every
    // following delta unprojectable — one `runtime.resyncRequired` per delta, which the Renderer
    // answers with a full authoritative hydrate. Read the projection first; fall back to the
    // authoritative load only when this process has no record of the turn at all (a job continued
    // after a Local Backend restart, whose thread was never loaded into this projection store).
    if let Some(state) = runtime
        .snapshot(thread_id)
        .and_then(|thread| projected_turn_state(&thread, turn_id))
    {
        return Ok(state);
    }
    let thread = runtime
        .read_thread(thread_id)
        .await
        .map_err(|_| MeetingConversationError::Runtime)?;
    projected_turn_state(&thread, turn_id).ok_or(MeetingConversationError::TurnMissing)
}

/// Upstream state for a turn the projection still calls in progress, or `None` to keep waiting.
///
/// Read-only by construction: `peek_turn_state` does not fold the snapshot into the projection, so
/// this cannot disturb the increments the Renderer is folding for the same turn.
async fn reconcile_turn_observation(
    runtime: &CodexConversationRuntime,
    thread_id: &str,
    turn_id: &str,
) -> Option<MeetingTurnObservation> {
    match runtime.peek_turn_state(thread_id, turn_id).await {
        Ok(Some(TurnState::Completed)) => Some(MeetingTurnObservation::Completed),
        Ok(Some(TurnState::Interrupted)) => Some(MeetingTurnObservation::Interrupted),
        Ok(Some(TurnState::Failed)) => Some(MeetingTurnObservation::Failed),
        // In progress upstream too, or upstream cannot answer right now: the caller's own retry
        // and termination paths own that, so keep observing rather than settle the job on it.
        Ok(Some(TurnState::InProgress)) | Ok(None) | Err(_) => None,
    }
}

fn projected_turn_state(
    thread: &catalyst_projections::ThreadView,
    turn_id: &str,
) -> Option<MeetingTurnState> {
    thread
        .turns
        .iter()
        .find(|turn| turn.id == turn_id)
        .map(|turn| match turn.state {
            TurnState::InProgress => MeetingTurnState::InProgress,
            TurnState::Completed => MeetingTurnState::Completed,
            TurnState::Interrupted => MeetingTurnState::Interrupted,
            TurnState::Failed => MeetingTurnState::Failed,
        })
}

fn managed_meeting_skill_id(skill_id: &str) -> Result<&'static str, MeetingConversationError> {
    match skill_id {
        MEETING_MINUTE_SKILL_ID => Ok(MEETING_MINUTE_SKILL_ID),
        DOCUMENTS_SKILL_ID => Ok(DOCUMENTS_SKILL_ID),
        _ => Err(MeetingConversationError::SkillUnavailable),
    }
}

fn map_reasoning_effort(effort: &str) -> Result<ReasoningEffortResource, MeetingConversationError> {
    match effort {
        "low" => Ok(ReasoningEffortResource::Low),
        "medium" => Ok(ReasoningEffortResource::Medium),
        "high" => Ok(ReasoningEffortResource::High),
        "xhigh" => Ok(ReasoningEffortResource::Xhigh),
        "max" => Ok(ReasoningEffortResource::Max),
        _ => Err(MeetingConversationError::InvalidReasoningEffort),
    }
}

fn map_turn_attachment(attachment: TurnAttachmentSnapshot) -> TurnAttachmentResource {
    TurnAttachmentResource {
        name: attachment.name,
        path: attachment.path,
        kind: match attachment.kind {
            TurnAttachmentKindSnapshot::File => TurnAttachmentKindResource::File,
            TurnAttachmentKindSnapshot::Image => TurnAttachmentKindResource::Image,
        },
        entry_kind: match attachment.entry_kind {
            TurnAttachmentEntryKindSnapshot::File => TurnAttachmentEntryKindResource::File,
            TurnAttachmentEntryKindSnapshot::Directory => {
                TurnAttachmentEntryKindResource::Directory
            }
        },
        files: attachment
            .files
            .into_iter()
            .map(map_turn_attachment)
            .collect(),
    }
}

fn map_product_conversation_error(error: ProductConversationError) -> MeetingConversationError {
    match error {
        ProductConversationError::WorkspaceUnavailable
        | ProductConversationError::InvalidWorkspace => MeetingConversationError::InvalidWorkspace,
        ProductConversationError::CommandRejected => MeetingConversationError::Runtime,
        ProductConversationError::Runtime(error) => map_runtime_error(error),
    }
}

fn map_meeting_command_error(
    error: catalyst_local_api::ApiCommandError,
) -> MeetingConversationError {
    match error.code.as_str() {
        "points_exhausted" => MeetingConversationError::PointsExhausted,
        "quota_unavailable" => MeetingConversationError::QuotaUnavailable,
        _ => MeetingConversationError::Runtime,
    }
}

fn map_runtime_error(error: crate::RuntimeError) -> MeetingConversationError {
    match error {
        crate::RuntimeError::PointsExhausted => MeetingConversationError::PointsExhausted,
        crate::RuntimeError::QuotaUnavailable => MeetingConversationError::QuotaUnavailable,
        _ => MeetingConversationError::Runtime,
    }
}

#[derive(Clone, Copy, Debug, Eq, Error, PartialEq)]
pub enum MeetingConversationError {
    #[error("meeting workspace is invalid")]
    InvalidWorkspace,
    #[error("meeting conversation runtime failed")]
    Runtime,
    #[error("Catalyst points are exhausted")]
    PointsExhausted,
    #[error("Catalyst points are temporarily unavailable")]
    QuotaUnavailable,
    #[error("meeting turn is missing")]
    TurnMissing,
    #[error("meeting Skill is unavailable")]
    SkillUnavailable,
    #[error("meeting reasoning effort is invalid")]
    InvalidReasoningEffort,
    #[error("meeting interaction is unavailable")]
    InteractionUnavailable,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn managed_meeting_skills_are_identified_without_a_version() {
        // A version belongs to the deployment, not to this Local Backend. Asserting one here is what the
        // previous test did, and it kept passing while the packaged build could not resolve either
        // Skill — the release adds `+release.N` build metadata that no compiled-in string carries.
        assert_eq!(
            managed_meeting_skill_id(MEETING_MINUTE_SKILL_ID),
            Ok(MEETING_MINUTE_SKILL_ID)
        );
        assert_eq!(
            managed_meeting_skill_id(DOCUMENTS_SKILL_ID),
            Ok(DOCUMENTS_SKILL_ID)
        );
        assert_eq!(
            managed_meeting_skill_id("unmanaged-skill"),
            Err(MeetingConversationError::SkillUnavailable)
        );
    }

    #[test]
    fn meeting_reasoning_uses_the_main_command_contract() {
        assert_eq!(
            map_reasoning_effort("low").unwrap(),
            ReasoningEffortResource::Low
        );
        assert_eq!(
            map_reasoning_effort("medium").unwrap(),
            ReasoningEffortResource::Medium
        );
        assert_eq!(
            map_reasoning_effort("high").unwrap(),
            ReasoningEffortResource::High
        );
        assert_eq!(
            map_reasoning_effort("xhigh").unwrap(),
            ReasoningEffortResource::Xhigh
        );
        assert_eq!(
            map_reasoning_effort("max").unwrap(),
            ReasoningEffortResource::Max
        );
    }
}

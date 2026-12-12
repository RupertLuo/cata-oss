use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::application::ports::turn_gateway::{
    NativeCapabilityRelease, NativeSkillSelection, NativeTurnAccepted, NativeTurnAttachment,
    NativeTurnRequest, TurnGateway,
};
use crate::application::prompt_assembly::{PromptBlock, PromptProvenance, assemble};
use crate::domain::placements::ThreadId;
use crate::domain::skills::AtomicSkillRef;
use crate::domain::turn_presentations::TurnPresentationDraft;

pub type SkillPreparationFuture<'a> =
    Pin<Box<dyn Future<Output = Result<PreparedSkills, TurnPreflightError>> + Send + 'a>>;

pub trait PlacementContextResolver {
    fn resolve(
        &self,
        thread_id: &ThreadId,
        revision: i64,
    ) -> Result<Option<PathBuf>, TurnPreflightError>;
}

pub trait SkillPreparer: Send + Sync {
    fn prepare<'a>(&'a self, thread_id: &'a ThreadId) -> SkillPreparationFuture<'a>;
}

pub trait RunMetadataStore {
    /// A pending submission must fail closed: it may already have reached native execution.
    fn accepted(&self, client_request_id: &str)
    -> Result<Option<AcceptedTurn>, TurnPreflightError>;

    /// Admits only a new request identity, before any native side effect.
    fn begin(&self, snapshot: &TurnRunSnapshot) -> Result<(), TurnPreflightError>;

    fn accept(
        &self,
        snapshot: &TurnRunSnapshot,
        accepted: &NativeTurnAccepted,
        accepted_at: i64,
    ) -> Result<AcceptedTurn, TurnPreflightError>;
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PreparedSkills {
    pub atomics: Vec<AtomicSkillRef>,
    pub selected_skills: Vec<NativeSkillSelection>,
    pub policy_revision: String,
    pub allowed_skill_releases: Vec<NativeCapabilityRelease>,
    pub selected_plugin_ids: Vec<String>,
    pub presentation: TurnPresentationDraft,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TurnPreflightRequest {
    pub client_request_id: String,
    pub thread_id: ThreadId,
    pub placement_revision: i64,
    pub visible_prompt: String,
    pub contributed_blocks: Vec<PromptBlock>,
    pub input_attachments: Vec<TurnInputAttachment>,
    pub attachments: Vec<NativeTurnAttachment>,
    pub requested_at: i64,
}

#[derive(Clone, Eq, PartialEq)]
pub struct TurnRunSnapshot {
    pub client_request_id: String,
    pub thread_id: ThreadId,
    pub placement_revision: i64,
    pub attachments: Vec<TurnInputAttachment>,
    pub atomic_skills: Vec<AtomicSkillRef>,
    pub policy_revision: String,
    pub request_digest: String,
    pub requested_at: i64,
    pub presentation: TurnPresentationDraft,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AcceptedTurn {
    pub client_request_id: String,
    pub thread_id: ThreadId,
    pub turn_id: String,
    pub presentation: TurnPresentationDraft,
    pub input: TurnInputSnapshot,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub enum TurnInputAttachmentKind {
    File,
    Image,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub enum TurnInputAttachmentEntryKind {
    File,
    Directory,
}

#[derive(Clone, Eq, PartialEq, Serialize, Deserialize)]
pub struct TurnInputAttachment {
    pub name: String,
    pub path: String,
    pub kind: TurnInputAttachmentKind,
    pub entry_kind: TurnInputAttachmentEntryKind,
    pub files: Vec<TurnInputAttachment>,
}

impl std::fmt::Debug for TurnInputAttachment {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("TurnInputAttachment")
            .field("name", &self.name)
            .field("path", &"[REDACTED]")
            .field("kind", &self.kind)
            .field("entry_kind", &self.entry_kind)
            .field("file_count", &self.files.len())
            .finish()
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TurnInputSnapshot {
    pub client_request_id: String,
    pub thread_id: ThreadId,
    pub turn_id: String,
    pub attachments: Vec<TurnInputAttachment>,
}

impl std::fmt::Debug for TurnRunSnapshot {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("TurnRunSnapshot")
            .field("client_request_id", &self.client_request_id)
            .field("thread_id", &self.thread_id)
            .field("placement_revision", &self.placement_revision)
            .field("attachment_count", &self.attachments.len())
            .field("atomic_skill_count", &self.atomic_skills.len())
            .field("policy_revision", &self.policy_revision)
            .field("request_digest", &self.request_digest)
            .field("requested_at", &self.requested_at)
            .field("presentation", &self.presentation)
            .finish()
    }
}

pub struct TurnPreflightPipeline<V, S, R, G> {
    placement: V,
    skills: S,
    runs: R,
    gateway: G,
}

impl<V, S, R, G> TurnPreflightPipeline<V, S, R, G>
where
    V: PlacementContextResolver,
    S: SkillPreparer,
    R: RunMetadataStore,
    G: TurnGateway,
{
    pub fn new(placement: V, skills: S, runs: R, gateway: G) -> Self {
        Self {
            placement,
            skills,
            runs,
            gateway,
        }
    }

    pub async fn start(
        &self,
        request: TurnPreflightRequest,
    ) -> Result<AcceptedTurn, TurnPreflightError> {
        if let Some(accepted) = self.runs.accepted(&request.client_request_id)? {
            if accepted.thread_id != request.thread_id
                || accepted.input.attachments != request.input_attachments
            {
                return Err(TurnPreflightError::MetadataUnavailable);
            }
            return Ok(accepted);
        }

        let cwd = self
            .placement
            .resolve(&request.thread_id, request.placement_revision)?;
        let skills = self.skills.prepare(&request.thread_id).await?;
        let mut blocks = request.contributed_blocks.clone();
        let application_context = assemble(&blocks);
        if !request.visible_prompt.trim().is_empty() {
            blocks.push(PromptBlock::new(
                PromptProvenance::User,
                request.visible_prompt.clone(),
            ));
        }
        let request_prompt = assemble(&blocks);
        let request_digest = request_digest(&request, &skills, &request_prompt);
        let native_attachments = request.attachments;
        let snapshot = TurnRunSnapshot {
            client_request_id: request.client_request_id,
            thread_id: request.thread_id.clone(),
            placement_revision: request.placement_revision,
            attachments: request.input_attachments,
            atomic_skills: skills.atomics,
            policy_revision: skills.policy_revision,
            request_digest,
            requested_at: request.requested_at,
            presentation: skills.presentation,
        };

        self.runs.begin(&snapshot)?;
        let accepted = self
            .gateway
            .start(
                NativeTurnRequest::new(
                    request.thread_id,
                    request.visible_prompt,
                    application_context,
                    skills.selected_skills,
                    skills.allowed_skill_releases,
                )
                .with_cwd(cwd)
                .with_attachments(native_attachments)
                .with_selected_plugin_ids(skills.selected_plugin_ids),
            )
            .await
            .map_err(|_| TurnPreflightError::NativeTurnUnavailable)?;
        self.runs
            .accept(&snapshot, &accepted, request.requested_at)
            .map_err(|_| TurnPreflightError::NativeTurnUnavailable)
    }
}

#[derive(Serialize)]
struct RequestDigestInput<'a> {
    thread_id: &'a str,
    placement_revision: i64,
    visible_prompt: &'a str,
    attachments: &'a [NativeTurnAttachment],
    atomic_skills: &'a [AtomicSkillRef],
    policy_revision: &'a str,
}

fn request_digest(
    request: &TurnPreflightRequest,
    skills: &PreparedSkills,
    visible_prompt: &str,
) -> String {
    let canonical = serde_json::to_vec(&RequestDigestInput {
        thread_id: request.thread_id.as_str(),
        placement_revision: request.placement_revision,
        visible_prompt,
        attachments: &request.attachments,
        atomic_skills: &skills.atomics,
        policy_revision: &skills.policy_revision,
    })
    .expect("turn request digest input is serializable");
    Sha256::digest(canonical)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[derive(Clone, Debug, Eq, PartialEq, thiserror::Error)]
pub enum TurnPreflightError {
    #[error("thread placement is invalid or stale")]
    PlacementInvalid,
    #[error("turn attachments are invalid")]
    AttachmentsInvalid,
    #[error("turn Skills could not be expanded and authorized")]
    SkillsUnavailable,
    #[error("the selected Expert profile is unavailable")]
    ExpertProfileUnavailable,
    #[error("the selected Expert manifest is invalid")]
    ExpertManifestInvalid,
    #[error("an Expert Skill release is unavailable")]
    ExpertSkillUnavailable,
    #[error("a selected Skill is outside the active Expert pool")]
    SkillOutsideExpertPool,
    #[error("private Skill authorization is unavailable")]
    PrivateSkillAuthorizationUnavailable,
    #[error("a private Skill resource is unavailable")]
    PrivateSkillResourceUnavailable,
    #[error("turn run metadata is unavailable")]
    MetadataUnavailable,
    #[error("native turn acceptance is unknown; it may already have started")]
    NativeTurnUnavailable,
}

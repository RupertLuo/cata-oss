//! Submission-specific capabilities; persistence and native execution reuse desktop-core ports.
use super::SkillSelection;
use catalyst_desktop_core::application::ports::plugin_grant_repository::PluginGrantRepository;
use catalyst_desktop_core::application::ports::turn_gateway::NativeTurnAttachment;
use catalyst_desktop_core::application::turn_preflight::{
    PlacementContextResolver, RunMetadataStore, SkillPreparationFuture, TurnInputAttachment,
    TurnPreflightError,
};
use catalyst_desktop_core::domain::placements::ThreadId;
use catalyst_desktop_core::domain::plugins::{ExternalCapabilityGrant, PluginDescriptor};
use catalyst_desktop_core::domain::turn_presentations::TurnPresentationSkillSource;
use std::sync::Arc;

#[derive(Clone, Debug)]
pub(crate) struct TurnCapabilityRequest {
    pub(crate) explicit_skills: Vec<SkillSelection>,
    pub(crate) plugins: Vec<PluginDescriptor>,
    pub(crate) plugin_grants: Vec<ExternalCapabilityGrant>,
    pub(crate) explicit_skill_source: TurnPresentationSkillSource,
}

impl TurnCapabilityRequest {
    pub(crate) fn new(
        explicit_skills: Vec<SkillSelection>,
        plugins: Vec<PluginDescriptor>,
        plugin_grants: Vec<ExternalCapabilityGrant>,
        explicit_skill_source: TurnPresentationSkillSource,
    ) -> Self {
        Self {
            explicit_skills,
            plugins,
            plugin_grants,
            explicit_skill_source,
        }
    }
}

pub(crate) trait TurnSkillPreparation: Send + Sync {
    fn prepare<'a>(
        &'a self,
        thread_id: &'a ThreadId,
        requested: &'a TurnCapabilityRequest,
    ) -> SkillPreparationFuture<'a>;
}

pub(crate) trait AttachmentNormalizer: Send + Sync {
    fn normalize(
        &self,
        attachments: Vec<TurnInputAttachment>,
    ) -> Result<(Vec<TurnInputAttachment>, Vec<NativeTurnAttachment>), TurnPreflightError>;
}

pub(crate) struct TurnSubmissionPorts {
    pub placement: Arc<dyn PlacementContextResolver + Send + Sync>,
    pub runs: Arc<dyn RunMetadataStore + Send + Sync>,
    pub grants: Arc<dyn PluginGrantRepository + Send + Sync>,
    pub skills: Arc<dyn TurnSkillPreparation>,
    pub attachments: Arc<dyn AttachmentNormalizer>,
}

use catalyst_desktop_core::application::turn_preflight::TurnInputAttachment;

#[derive(Clone, Debug)]
pub(crate) struct SkillSelection {
    pub id: String,
    pub version: String,
}

#[derive(Clone, Debug)]
pub(crate) struct ExternalCapabilitySelection {
    pub plugin_id: String,
    pub version: String,
    pub capability_root_id: String,
}

pub(crate) struct TurnSubmissionCommand {
    pub client_request_id: String,
    pub thread_id: String,
    pub placement_revision: i32,
    pub prompt: String,
    pub attachments: Vec<TurnInputAttachment>,
    pub explicit_skills: Vec<SkillSelection>,
    pub external_capabilities: Vec<ExternalCapabilitySelection>,
}

// Boundary: strict Local API DTOs for PPT Pro; transports user input to Local Backend without owning files,
// conversations, or presentation-generation policy.

use catalyst_ppt_pro::{
    PptProFocus, PptProPagePlan, PptProScenario, PptProStartInput, TemplateKind, TemplateRole,
    TemplateSelection, TemplateStatus,
};
use futures_util::future::BoxFuture;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "mode", rename_all = "camelCase", deny_unknown_fields)]
pub enum PptProStartRequest {
    #[serde(rename_all = "camelCase")]
    Create {
        scenario: Option<PptProScenario>,
        #[serde(default)]
        other_scenario: Option<String>,
        #[serde(default)]
        focuses: Vec<PptProFocus>,
        #[serde(default)]
        custom_focus: Option<String>,
        pages: PptProPagePlan,
        template: TemplateSelection,
        #[serde(default)]
        reference_file_ids: Vec<String>,
        #[serde(default)]
        other_requirements: String,
    },
    #[serde(rename_all = "camelCase")]
    ReviseExisting {
        source_pptx_file_id: String,
        #[serde(default)]
        reference_file_ids: Vec<String>,
        #[serde(default)]
        other_requirements: String,
    },
}

impl PptProStartRequest {
    pub fn into_input(self) -> PptProStartInput {
        match self {
            Self::Create {
                scenario,
                other_scenario,
                focuses,
                custom_focus,
                pages,
                template,
                reference_file_ids,
                other_requirements,
            } => PptProStartInput::Create {
                scenario,
                other_scenario,
                focuses,
                custom_focus,
                pages,
                template,
                reference_file_ids,
                other_requirements,
            },
            Self::ReviseExisting {
                source_pptx_file_id,
                reference_file_ids,
                other_requirements,
            } => PptProStartInput::ReviseExisting {
                source_pptx_file_id,
                reference_file_ids,
                other_requirements,
            },
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PptProTemplateImportRequest {
    pub file_id: String,
    pub display_name: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PptProTemplateRenameRequest {
    pub display_name: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PptProFileResource {
    pub id: String,
    pub name: String,
    pub sha256: String,
    pub size_bytes: u64,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PptProHostFileImportRequest {
    pub name: String,
    pub path: PathBuf,
    pub sha256: String,
    pub size_bytes: u64,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PptProTemplateResource {
    pub id: String,
    pub kind: TemplateKind,
    pub display_name: String,
    pub source_sha256: String,
    pub size_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview_media_type: Option<String>,
    pub created_at: Option<String>,
    pub status: TemplateStatus,
    pub compiler_version: Option<String>,
    pub available_roles: Vec<TemplateRole>,
    pub compiled_at: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PptProTemplatePreviewResource {
    pub bytes: Vec<u8>,
    pub media_type: &'static str,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PptProConversationStartRequest {
    pub intake: PptProStartRequest,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<crate::ReasoningEffortResource>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PptProCapabilityReason {
    AccountRequired,
    LocalBackendUnavailable,
    ModelUnavailable,
    SkillUnavailable,
    TemplateStoreUnavailable,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PptProCapabilityResource {
    pub available: bool,
    pub reason: Option<PptProCapabilityReason>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PptProConversationStartResource {
    pub thread_id: String,
    pub turn_id: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub enum PptProChatAction {
    ListTemplates,
    #[serde(rename_all = "camelCase")]
    PrepareTemplate {
        template_id: String,
    },
    #[serde(rename_all = "camelCase")]
    Start {
        request_id: String,
        intake: PptProStartRequest,
        #[serde(default)]
        reference_paths: Vec<String>,
    },
    #[serde(rename_all = "camelCase")]
    Status {
        request_id: String,
    },
    #[serde(rename_all = "camelCase")]
    Cancel {
        request_id: String,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PptProChatRequest {
    pub thread_id: String,
    pub turn_id: String,
    pub item_id: String,
    pub operation: PptProChatAction,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, thiserror::Error)]
pub enum PptProApiError {
    #[error("account_changed")]
    AccountChanged,
    #[error("invalid_request")]
    InvalidRequest,
    #[error("ppt_pro_request_conflict")]
    RequestConflict,
    #[error("ppt_pro_reference_unsupported")]
    ReferenceUnsupported,
    #[error("ppt_pro_reference_invalid")]
    ReferenceInvalid,
    #[error("ppt_pro_source_invalid")]
    SourceInvalid,
    #[error("ppt_pro_source_not_local")]
    SourceNotLocal,
    #[error("template_not_found")]
    TemplateNotFound,
    #[error("ppt_pro_unavailable")]
    Unavailable,
    #[error("ppt_pro_artifact_capture_unsupported")]
    ArtifactCaptureUnsupported,
    #[error("ppt_pro_artifact_too_large")]
    ArtifactTooLarge,
    #[error("ppt_pro_storage_full")]
    StorageFull,
    /// The Thread the client asked to prepare is not a PPT Pro Thread.
    ///
    /// Split out of [`Self::InvalidRequest`] because that code covered three unrelated gates —
    /// this one, the locked model and the form — and a failure could not be attributed to any of
    /// them from a production log. A diagnosis of the 2026-07-31 failures had to reason from
    /// timestamps because the code alone said nothing.
    #[error("ppt_pro_thread_invalid")]
    ThreadInvalid,
    /// The Thread exists and is PPT Pro, but is not on the model PPT Pro locks itself to.
    #[error("ppt_pro_model_locked")]
    ModelLocked,
    /// The Skill this session is entitled to no longer covers the deck Skill the release ships.
    ///
    /// Distinct from [`Self::Unavailable`] because the remedy is the opposite of what that one
    /// tells people to do: entitlements are armed once per verified sign-in and stay immutable
    /// while the session is open, so restarting Catalyst reuses the same stale set and only
    /// signing out and back in re-arms it. Collapsing the two sent every affected user through a
    /// restart that could not work.
    #[error("ppt_pro_skill_unavailable")]
    SkillUnavailable,
    #[error("ppt_pro_start_failed")]
    StartFailed,
    #[error("ppt_pro_template_compile_failed")]
    TemplateCompileFailed,
    #[error("ppt_pro_template_needs_compile")]
    TemplateNeedsCompile,
    #[error("ppt_pro_template_invalid")]
    TemplateInvalid,
}

pub type PptProFuture<'a, T> = BoxFuture<'a, Result<T, PptProApiError>>;

pub trait PptProPort: Send + Sync {
    fn chat_operation(
        &self,
        _expected: crate::ExpectedAccountAuthority,
        _request: PptProChatRequest,
    ) -> PptProFuture<'_, serde_json::Value> {
        Box::pin(async { Err(PptProApiError::Unavailable) })
    }
    fn capability(&self) -> PptProFuture<'_, PptProCapabilityResource>;
    fn list_templates(&self) -> PptProFuture<'_, Vec<PptProTemplateResource>>;
    fn read_template_preview(
        &self,
        template_id: String,
        account_id: String,
    ) -> PptProFuture<'_, PptProTemplatePreviewResource>;
    fn import_file(
        &self,
        expected: crate::ExpectedAccountAuthority,
        name: String,
        bytes: Vec<u8>,
    ) -> PptProFuture<'_, PptProFileResource>;
    fn import_host_file(
        &self,
        _expected: crate::ExpectedAccountAuthority,
        _name: String,
        _path: PathBuf,
        _account_id: String,
        _sha256: String,
        _size_bytes: u64,
    ) -> PptProFuture<'_, PptProFileResource> {
        Box::pin(async { Err(PptProApiError::InvalidRequest) })
    }
    fn remove_file(
        &self,
        expected: crate::ExpectedAccountAuthority,
        file_id: String,
    ) -> PptProFuture<'_, ()>;
    fn import_template(
        &self,
        expected: crate::ExpectedAccountAuthority,
        request: PptProTemplateImportRequest,
    ) -> PptProFuture<'_, PptProTemplateResource>;
    fn remove_template(
        &self,
        expected: crate::ExpectedAccountAuthority,
        template_id: String,
    ) -> PptProFuture<'_, ()>;
    fn rename_template(
        &self,
        expected: crate::ExpectedAccountAuthority,
        template_id: String,
        request: PptProTemplateRenameRequest,
    ) -> PptProFuture<'_, PptProTemplateResource>;
    fn recompile_template(
        &self,
        expected: crate::ExpectedAccountAuthority,
        template_id: String,
    ) -> PptProFuture<'_, PptProTemplateResource>;
    fn start_conversation(
        &self,
        expected: crate::ExpectedAccountAuthority,
        client_request_id: String,
        request: PptProConversationStartRequest,
    ) -> PptProFuture<'_, PptProConversationStartResource>;
}

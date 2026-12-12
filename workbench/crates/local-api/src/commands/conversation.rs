use std::fmt;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::{ExternalCapabilityResource, PlacementTargetResource, SkillReferenceResource};

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ApprovalPolicyResource {
    Untrusted,
    OnRequest,
    Never,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SandboxModeResource {
    ReadOnly,
    WorkspaceWrite,
    DangerFullAccess,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ApprovalsReviewerResource {
    User,
    AutoReview,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ReasoningEffortResource {
    Low,
    Medium,
    High,
    Xhigh,
    Max,
}

impl ReasoningEffortResource {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
            Self::Xhigh => "xhigh",
            Self::Max => "max",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ThreadStartRequest {
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub model_provider: Option<String>,
    pub initial_placement: PlacementTargetResource,
    #[serde(default)]
    pub approval_policy: Option<ApprovalPolicyResource>,
    #[serde(default)]
    pub approvals_reviewer: Option<ApprovalsReviewerResource>,
    #[serde(default)]
    pub sandbox: Option<SandboxModeResource>,
    #[serde(default)]
    pub reasoning_effort: Option<ReasoningEffortResource>,
    #[serde(default)]
    pub thread_source: Option<String>,
    #[serde(default)]
    pub ephemeral: bool,
    #[serde(default)]
    pub skills: Vec<SkillReferenceResource>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ThreadNameRequest {
    pub name: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ThreadModelRequest {
    pub model: String,
    #[serde(default)]
    pub reasoning_effort: Option<ReasoningEffortResource>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ThreadReasoningEffortRequest {
    pub reasoning_effort: ReasoningEffortResource,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ThreadPinRequest {
    pub pinned: bool,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ThreadForkRequest {
    #[serde(default)]
    pub last_turn_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ThreadRollbackRequest {
    pub num_turns: u32,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ThreadMetadataListRequest {
    pub thread_ids: Vec<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TurnAttachmentKindResource {
    File,
    Image,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TurnAttachmentEntryKindResource {
    File,
    Directory,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct TurnAttachmentResource {
    pub name: String,
    pub path: String,
    pub kind: TurnAttachmentKindResource,
    #[serde(default = "default_attachment_entry_kind")]
    pub entry_kind: TurnAttachmentEntryKindResource,
    #[serde(default)]
    pub files: Vec<TurnAttachmentResource>,
}

fn default_attachment_entry_kind() -> TurnAttachmentEntryKindResource {
    TurnAttachmentEntryKindResource::File
}

#[derive(Clone, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct TurnStartRequest {
    prompt: String,
    #[serde(default)]
    reasoning_effort: Option<ReasoningEffortResource>,
    #[serde(default)]
    approval_policy: Option<ApprovalPolicyResource>,
    #[serde(default)]
    approvals_reviewer: Option<ApprovalsReviewerResource>,
    #[serde(default)]
    sandbox: Option<SandboxModeResource>,
    #[serde(default)]
    attachments: Vec<TurnAttachmentResource>,
    #[serde(default)]
    explicit_skills: Vec<SkillReferenceResource>,
    #[serde(default)]
    external_capabilities: Vec<ExternalCapabilityResource>,
}

pub type TurnStartRequestParts = (
    String,
    Option<ReasoningEffortResource>,
    Option<ApprovalPolicyResource>,
    Option<ApprovalsReviewerResource>,
    Option<SandboxModeResource>,
    Vec<SkillReferenceResource>,
    Vec<ExternalCapabilityResource>,
    Vec<TurnAttachmentResource>,
);

impl TurnStartRequest {
    pub fn text(prompt: String) -> Self {
        Self {
            prompt,
            reasoning_effort: None,
            approval_policy: None,
            approvals_reviewer: None,
            sandbox: None,
            attachments: vec![],
            explicit_skills: vec![],
            external_capabilities: vec![],
        }
    }

    pub fn attachment_leaf_count(&self) -> usize {
        self.attachments
            .iter()
            .map(turn_attachment_leaf_count)
            .sum()
    }

    /// Every instruction-bearing field participates, so a reused request ID carrying a different
    /// message is rejected instead of silently replaying the previous turn's response.
    pub(crate) fn idempotency_fingerprint(&self) -> String {
        let mut hasher = Sha256::new();
        hasher.update(b"catalyst.turn.start.v1\0");
        let payload = (
            &self.prompt,
            &self.reasoning_effort,
            &self.approval_policy,
            &self.approvals_reviewer,
            &self.sandbox,
            &self.attachments,
            &self.explicit_skills,
            &self.external_capabilities,
        );
        match serde_json::to_vec(&payload) {
            Ok(encoded) => hasher.update(encoded),
            // Never collapse to one constant fingerprint: that would replay unrelated requests.
            Err(_) => {
                hasher.update(b"unencodable\0");
                hasher.update(self.prompt.as_bytes());
            }
        }
        format!("sha256:{:x}", hasher.finalize())
    }

    pub fn with_internal_attachment(mut self, attachment: TurnAttachmentResource) -> Self {
        self.attachments.push(attachment);
        self
    }

    pub fn with_reasoning_effort(mut self, effort: ReasoningEffortResource) -> Self {
        self.reasoning_effort = Some(effort);
        self
    }

    pub fn with_explicit_skills(mut self, skills: Vec<SkillReferenceResource>) -> Self {
        self.explicit_skills = skills;
        self
    }

    pub fn into_parts(self) -> TurnStartRequestParts {
        (
            self.prompt,
            self.reasoning_effort,
            self.approval_policy,
            self.approvals_reviewer,
            self.sandbox,
            self.explicit_skills,
            self.external_capabilities,
            self.attachments,
        )
    }
}

fn turn_attachment_leaf_count(attachment: &TurnAttachmentResource) -> usize {
    match attachment.entry_kind {
        TurnAttachmentEntryKindResource::File => 1,
        TurnAttachmentEntryKindResource::Directory => attachment
            .files
            .iter()
            .map(turn_attachment_leaf_count)
            .sum(),
    }
}

impl fmt::Debug for TurnStartRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("TurnStartRequest")
            .field("prompt", &"[REDACTED]")
            .field("reasoning_effort", &self.reasoning_effort)
            .field("explicit_skill_count", &self.explicit_skills.len())
            .field(
                "external_capability_count",
                &self.external_capabilities.len(),
            )
            .field("attachment_count", &self.attachments.len())
            .finish()
    }
}

#[derive(Clone, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct TurnSteerRequest {
    prompt: String,
}

impl TurnSteerRequest {
    pub(crate) fn idempotency_fingerprint(&self) -> String {
        let mut hasher = Sha256::new();
        hasher.update(b"catalyst.turn.steer.v1\0");
        hasher.update(self.prompt.as_bytes());
        format!("sha256:{:x}", hasher.finalize())
    }

    pub fn into_prompt(self) -> String {
        self.prompt
    }
}

impl fmt::Debug for TurnSteerRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("TurnSteerRequest")
            .field("prompt", &"[REDACTED]")
            .finish()
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TurnStateResource {
    InProgress,
    Completed,
    Interrupted,
    Failed,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ItemStateResource {
    Streaming,
    Completed,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ItemKindResource {
    UserInput,
    UserMessage,
    HookPrompt,
    AgentMessage,
    Reasoning,
    CommandExecution,
    FileChange,
    McpToolCall,
    DynamicToolCall,
    CollabAgentToolCall,
    SubAgentActivity,
    WebSearch,
    Plan,
    ImageView,
    Sleep,
    ImageGeneration,
    ReviewMode,
    ContextCompaction,
    Unknown,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemDetailResource {
    pub label: String,
    pub value: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChangeResource {
    pub path: String,
    pub kind: String,
    pub diff: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub move_path: Option<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum WebSearchActionKindResource {
    Search,
    OpenPage,
    FindInPage,
    Other,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemResource {
    pub id: String,
    pub kind: ItemKindResource,
    pub state: ItemStateResource,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub reasoning_summary: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub reasoning_content: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub details: Vec<ItemDetailResource>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub file_changes: Vec<FileChangeResource>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub progress_messages: Vec<String>,
    pub terminal_interaction_count: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_namespace: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_success: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub web_search_action: Option<WebSearchActionKindResource>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub web_search_queries: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub web_search_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub web_search_pattern: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub activity_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub saved_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result_available: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diagnostic_code: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnResource {
    pub id: String,
    pub state: TurnStateResource,
    pub items: Vec<ItemResource>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input: Option<TurnInputResource>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnInputResource {
    pub client_request_id: String,
    pub attachments: Vec<TurnAttachmentResource>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadResource {
    pub id: String,
    pub name: Option<String>,
    pub preview: String,
    pub ephemeral: bool,
    pub model_provider: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<ReasoningEffortResource>,
    pub cwd: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread_source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recency_at: Option<i64>,
    pub turns: Vec<TurnResource>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadListResource {
    pub data: Vec<ThreadResource>,
    pub next_cursor: Option<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
pub enum ThreadListRepresentationResource {
    #[serde(rename = "summary.v1")]
    SummaryV1,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSummaryResource {
    pub id: String,
    pub name: Option<String>,
    pub preview: String,
    pub ephemeral: bool,
    pub model_provider: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<ReasoningEffortResource>,
    pub cwd: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread_source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recency_at: Option<i64>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSummaryListResource {
    pub representation: ThreadListRepresentationResource,
    pub data: Vec<ThreadSummaryResource>,
    pub next_cursor: Option<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
pub enum ThreadHistoryRepresentationResource {
    #[serde(rename = "history.v1")]
    HistoryV1,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadHistoryPageResource {
    pub representation: ThreadHistoryRepresentationResource,
    pub thread: ThreadResource,
    pub next_cursor: Option<String>,
    pub active_turn_id: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadDisplayMetadataResource {
    pub thread_id: String,
    pub pinned: bool,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadMetadataListResource {
    pub data: Vec<ThreadDisplayMetadataResource>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextUsageResource {
    pub active_context_tokens: i64,
    pub auto_compact_scope_tokens: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_compact_scope_limit: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub full_context_window_limit: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tokens_until_compaction: Option<i64>,
}

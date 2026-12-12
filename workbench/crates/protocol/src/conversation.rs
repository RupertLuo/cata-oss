use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::fmt;

use serde::Deserialize;
use serde::Deserializer;
use serde::Serialize;
use serde_json::Value;
use thiserror::Error;

#[path = "user_input_history.rs"]
mod user_input_history;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtifactProvenanceSnapshot {
    pub thread_id: String,
    pub turn_id: String,
    pub quickstart_id: Option<String>,
    pub config_version: Option<String>,
    pub skill_releases: Vec<String>,
    pub context_manifest_digest: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ArtifactCaptureKindSnapshot {
    AutoCreated,
    #[default]
    ExplicitModified,
    LegacyImported,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ArtifactCompletionStatusSnapshot {
    #[default]
    Complete,
    Incomplete,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtifactSnapshot {
    pub id: String,
    pub digest: String,
    pub name: String,
    pub size: u64,
    pub mime_type: String,
    pub materialized_path: String,
    #[serde(default)]
    pub source_relative_path: String,
    #[serde(default)]
    pub capture_kind: ArtifactCaptureKindSnapshot,
    #[serde(default)]
    pub completion_status: ArtifactCompletionStatusSnapshot,
    pub provenance: ArtifactProvenanceSnapshot,
    pub created_at: i64,
    #[serde(default)]
    pub finalized_at: i64,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtifactListResponse {
    pub artifacts: Vec<ArtifactSnapshot>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtifactContentResponse {
    pub artifact_id: String,
    pub digest: String,
    pub mime_type: String,
    pub content_base64: String,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum QuickStartInputKindSnapshot {
    Text,
    LongText,
    Select,
    YearRange,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QuickStartInputOptionSnapshot {
    pub value: String,
    pub label: String,
    pub description: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QuickStartInputFieldSnapshot {
    pub id: String,
    pub label: String,
    pub kind: QuickStartInputKindSnapshot,
    pub required: bool,
    pub placeholder: Option<String>,
    pub help_text: Option<String>,
    pub default_value: Option<String>,
    pub options: Vec<QuickStartInputOptionSnapshot>,
    pub minimum: Option<i32>,
    pub maximum: Option<i32>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QuickStartSnapshot {
    pub id: String,
    pub version: String,
    pub label: String,
    pub description: String,
    pub prompt_template: String,
    pub input_fields: Vec<QuickStartInputFieldSnapshot>,
    #[serde(default)]
    pub default_skill: Option<SkillReferenceSnapshot>,
    pub allowed_artifact_kinds: Vec<String>,
    pub output_format: String,
    pub available: bool,
    pub unavailable_code: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QuickStartListResponse {
    pub quickstarts: Vec<QuickStartSnapshot>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadStartParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approval_policy: Option<ApprovalPolicy>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approvals_reviewer: Option<ApprovalsReviewer>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sandbox: Option<SandboxMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permissions: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread_source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config: Option<Value>,
    pub ephemeral: bool,
}

impl ThreadStartParams {
    pub const fn ephemeral() -> Self {
        Self {
            model: None,
            model_provider: None,
            cwd: None,
            approval_policy: None,
            approvals_reviewer: None,
            sandbox: None,
            permissions: None,
            thread_source: None,
            config: None,
            ephemeral: true,
        }
    }

    pub const fn persistent() -> Self {
        Self {
            model: None,
            model_provider: None,
            cwd: None,
            approval_policy: None,
            approvals_reviewer: None,
            sandbox: None,
            permissions: None,
            thread_source: None,
            config: None,
            ephemeral: false,
        }
    }

    pub fn with_model(mut self, provider: impl Into<String>, model: impl Into<String>) -> Self {
        self.model_provider = Some(provider.into());
        self.model = Some(model.into());
        self
    }

    pub fn with_cwd(mut self, cwd: impl Into<String>) -> Self {
        self.cwd = Some(cwd.into());
        self
    }

    pub fn with_approval_policy(mut self, approval_policy: ApprovalPolicy) -> Self {
        self.approval_policy = Some(approval_policy);
        self
    }

    pub fn with_approvals_reviewer(mut self, reviewer: ApprovalsReviewer) -> Self {
        self.approvals_reviewer = Some(reviewer);
        self
    }

    pub fn with_sandbox(mut self, sandbox: SandboxMode) -> Self {
        self.sandbox = Some(sandbox);
        self
    }

    pub fn with_permission_profile(mut self, profile_id: impl Into<String>) -> Self {
        self.permissions = Some(profile_id.into());
        self
    }

    pub fn with_thread_source(mut self, source: impl Into<String>) -> Self {
        self.thread_source = Some(source.into());
        self
    }

    pub fn with_reasoning_effort(mut self, effort: impl Into<String>) -> Self {
        self.config = Some(serde_json::json!({"model_reasoning_effort": effort.into()}));
        self
    }

    pub fn reasoning_effort(&self) -> Option<&str> {
        self.config
            .as_ref()?
            .get("model_reasoning_effort")?
            .as_str()
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ApprovalPolicy {
    Untrusted,
    OnRequest,
    Never,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalsReviewer {
    User,
    AutoReview,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", tag = "type")]
pub enum SandboxPolicy {
    ReadOnly {
        #[serde(rename = "networkAccess")]
        network_access: bool,
    },
    WorkspaceWrite {
        #[serde(rename = "writableRoots")]
        writable_roots: Vec<String>,
        #[serde(rename = "networkAccess")]
        network_access: bool,
        #[serde(rename = "excludeTmpdirEnvVar")]
        exclude_tmpdir_env_var: bool,
        #[serde(rename = "excludeSlashTmp")]
        exclude_slash_tmp: bool,
    },
    DangerFullAccess,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum SandboxMode {
    ReadOnly,
    WorkspaceWrite,
    DangerFullAccess,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadDeleteParams {
    pub thread_id: String,
}

impl ThreadDeleteParams {
    pub fn new(thread_id: impl Into<String>) -> Self {
        Self {
            thread_id: thread_id.into(),
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSetNameParams {
    pub thread_id: String,
    pub name: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadModelUpdateParams {
    thread_id: String,
    model: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    effort: Option<String>,
}

impl ThreadModelUpdateParams {
    pub fn new(thread_id: impl Into<String>, model: impl Into<String>) -> Self {
        Self {
            thread_id: thread_id.into(),
            model: model.into(),
            effort: None,
        }
    }

    pub fn with_effort(mut self, effort: impl Into<String>) -> Self {
        self.effort = Some(effort.into());
        self
    }

    pub fn thread_id(&self) -> &str {
        &self.thread_id
    }

    pub fn model(&self) -> &str {
        &self.model
    }

    pub fn effort(&self) -> Option<&str> {
        self.effort.as_deref()
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct ThreadModelUpdateResponse {}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadReasoningEffortUpdateParams {
    thread_id: String,
    effort: String,
}

impl ThreadReasoningEffortUpdateParams {
    pub fn new(thread_id: impl Into<String>, effort: impl Into<String>) -> Self {
        Self {
            thread_id: thread_id.into(),
            effort: effort.into(),
        }
    }

    pub fn thread_id(&self) -> &str {
        &self.thread_id
    }

    pub fn effort(&self) -> &str {
        &self.effort
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct ThreadReasoningEffortUpdateResponse {}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSettingsUpdateParams {
    thread_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    approval_policy: Option<ApprovalPolicy>,
    #[serde(skip_serializing_if = "Option::is_none")]
    approvals_reviewer: Option<ApprovalsReviewer>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sandbox_policy: Option<SandboxPolicy>,
}

impl ThreadSettingsUpdateParams {
    pub fn new(
        thread_id: impl Into<String>,
        effort: Option<String>,
        approval_policy: Option<ApprovalPolicy>,
        approvals_reviewer: Option<ApprovalsReviewer>,
        sandbox_policy: Option<SandboxPolicy>,
    ) -> Self {
        Self {
            thread_id: thread_id.into(),
            effort,
            approval_policy,
            approvals_reviewer,
            sandbox_policy,
        }
    }

    pub fn thread_id(&self) -> &str {
        &self.thread_id
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct ThreadSettingsUpdateResponse {}

impl ThreadSetNameParams {
    pub fn new(thread_id: impl Into<String>, name: impl Into<String>) -> Self {
        Self {
            thread_id: thread_id.into(),
            name: name.into(),
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadArchiveParams {
    pub thread_id: String,
}

impl ThreadArchiveParams {
    pub fn new(thread_id: impl Into<String>) -> Self {
        Self {
            thread_id: thread_id.into(),
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadUnarchiveParams {
    pub thread_id: String,
}

impl ThreadUnarchiveParams {
    pub fn new(thread_id: impl Into<String>) -> Self {
        Self {
            thread_id: thread_id.into(),
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadForkParams {
    pub thread_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_turn_id: Option<String>,
}

impl ThreadForkParams {
    pub fn new(thread_id: impl Into<String>, last_turn_id: Option<String>) -> Self {
        Self {
            thread_id: thread_id.into(),
            last_turn_id,
        }
    }
}

#[derive(Clone, Debug, Eq, Error, PartialEq)]
#[error("num_turns must be greater than zero")]
pub struct ThreadRollbackParamsError;

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadRollbackParams {
    pub thread_id: String,
    pub num_turns: u32,
}

impl ThreadRollbackParams {
    pub fn new(
        thread_id: impl Into<String>,
        num_turns: u32,
    ) -> Result<Self, ThreadRollbackParamsError> {
        if num_turns == 0 {
            return Err(ThreadRollbackParamsError);
        }
        Ok(Self {
            thread_id: thread_id.into(),
            num_turns,
        })
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadMetadataListParams {
    pub thread_ids: Vec<String>,
}

impl ThreadMetadataListParams {
    pub fn new(thread_ids: Vec<String>) -> Self {
        Self { thread_ids }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ThreadDisplayMetadataSnapshot {
    pub thread_id: String,
    pub pinned: bool,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
pub struct ThreadMetadataListResponse {
    pub threads: Vec<ThreadDisplayMetadataSnapshot>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadPinUpdateParams {
    pub thread_id: String,
    pub pinned: bool,
}

impl ThreadPinUpdateParams {
    pub fn new(thread_id: impl Into<String>, pinned: bool) -> Self {
        Self {
            thread_id: thread_id.into(),
            pinned,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
pub struct ThreadPinUpdateResponse {
    pub thread: ThreadDisplayMetadataSnapshot,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadReadParams {
    pub thread_id: String,
    pub include_turns: bool,
}

impl ThreadReadParams {
    pub fn with_turns(thread_id: impl Into<String>) -> Self {
        Self {
            thread_id: thread_id.into(),
            include_turns: true,
        }
    }

    pub fn without_turns(thread_id: impl Into<String>) -> Self {
        Self {
            thread_id: thread_id.into(),
            include_turns: false,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadResumeParams {
    pub thread_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exclude_turns: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub initial_turns_page: Option<ThreadTurnsPageRequest>,
}

impl ThreadResumeParams {
    pub fn new(thread_id: impl Into<String>) -> Self {
        Self {
            thread_id: thread_id.into(),
            exclude_turns: None,
            initial_turns_page: None,
        }
    }

    pub fn with_initial_turns_page(thread_id: impl Into<String>, limit: u32) -> Self {
        Self {
            thread_id: thread_id.into(),
            exclude_turns: Some(true),
            initial_turns_page: Some(ThreadTurnsPageRequest::latest(limit)),
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ThreadTurnsSortDirection {
    Desc,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ThreadTurnsItemsView {
    Full,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadTurnsPageRequest {
    pub limit: u32,
    pub sort_direction: ThreadTurnsSortDirection,
    pub items_view: ThreadTurnsItemsView,
}

impl ThreadTurnsPageRequest {
    pub fn latest(limit: u32) -> Self {
        Self {
            limit,
            sort_direction: ThreadTurnsSortDirection::Desc,
            items_view: ThreadTurnsItemsView::Full,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadTurnsListParams {
    pub thread_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    pub limit: u32,
    pub sort_direction: ThreadTurnsSortDirection,
    pub items_view: ThreadTurnsItemsView,
}

impl ThreadTurnsListParams {
    pub fn latest(thread_id: impl Into<String>, cursor: Option<String>, limit: u32) -> Self {
        Self {
            thread_id: thread_id.into(),
            cursor,
            limit,
            sort_direction: ThreadTurnsSortDirection::Desc,
            items_view: ThreadTurnsItemsView::Full,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ThreadTurnsPageResponse {
    pub data: Vec<TurnSnapshot>,
    pub next_cursor: Option<String>,
    pub backwards_cursor: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadCompactStartParams {
    pub thread_id: String,
}

impl ThreadCompactStartParams {
    pub fn new(thread_id: impl Into<String>) -> Self {
        Self {
            thread_id: thread_id.into(),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct ThreadCompactStartResponse {}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AutoCompactTokenLimitScope {
    #[default]
    Total,
    BodyAfterPrefix,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum MergeStrategy {
    Replace,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigEdit {
    pub key_path: String,
    pub value: Value,
    pub merge_strategy: MergeStrategy,
}

impl ConfigEdit {
    pub fn replace(key_path: impl Into<String>, value: Value) -> Self {
        Self {
            key_path: key_path.into(),
            value,
            merge_strategy: MergeStrategy::Replace,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoCompactSettingsWriteParams {
    pub edits: Vec<ConfigEdit>,
    pub reload_user_config: bool,
}

#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoCompactSettingsReadParams {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub include_layers: bool,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ConfigWriteResponse {
    pub status: String,
    pub version: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AutoCompactSettingsSnapshot {
    pub enabled: bool,
    pub threshold_tokens: Option<i64>,
    pub scope: AutoCompactTokenLimitScope,
}

#[derive(Deserialize)]
pub struct AutoCompactSettingsReadResponse {
    pub config: AutoCompactConfig,
}

#[derive(Deserialize)]
pub struct AutoCompactConfig {
    #[serde(default)]
    pub model_auto_compact_enabled: Option<bool>,
    #[serde(default)]
    pub model_auto_compact_token_limit: Option<i64>,
    #[serde(default)]
    pub model_auto_compact_token_limit_scope: Option<AutoCompactTokenLimitScope>,
}

impl AutoCompactSettingsReadResponse {
    pub fn into_snapshot(self) -> AutoCompactSettingsSnapshot {
        AutoCompactSettingsSnapshot {
            enabled: self.config.model_auto_compact_enabled.unwrap_or(true),
            threshold_tokens: self.config.model_auto_compact_token_limit,
            scope: self
                .config
                .model_auto_compact_token_limit_scope
                .unwrap_or_default(),
        }
    }
}

#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadListParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archived: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub use_state_db_only: Option<bool>,
}

impl ThreadListParams {
    pub fn state_db(cursor: Option<String>, limit: u32, cwd: Option<String>) -> Self {
        Self {
            cursor,
            limit: Some(limit),
            cwd,
            archived: None,
            use_state_db_only: Some(true),
        }
    }

    pub fn with_archived(mut self, archived: bool) -> Self {
        self.archived = Some(archived);
        self
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ThreadListResponse {
    pub data: Vec<ThreadSnapshot>,
    pub next_cursor: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ThreadStartResponse {
    pub thread: ThreadSnapshot,
    pub model: String,
    pub model_provider: String,
    #[serde(default)]
    service_tier: Option<serde_json::Value>,
    #[serde(default)]
    cwd: Option<serde_json::Value>,
    #[serde(default)]
    runtime_workspace_roots: Option<serde_json::Value>,
    #[serde(default)]
    instruction_sources: Option<serde_json::Value>,
    #[serde(default)]
    approval_policy: Option<serde_json::Value>,
    #[serde(default)]
    approvals_reviewer: Option<serde_json::Value>,
    #[serde(default)]
    sandbox: Option<serde_json::Value>,
    #[serde(default)]
    active_permission_profile: Option<serde_json::Value>,
    #[serde(default)]
    reasoning_effort: Option<serde_json::Value>,
    #[serde(default)]
    multi_agent_mode: Option<serde_json::Value>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
pub struct ThreadReadResponse {
    pub thread: ThreadSnapshot,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ThreadResumeResponse {
    pub thread: ThreadSnapshot,
    pub model: String,
    pub model_provider: String,
    #[serde(default)]
    service_tier: Option<serde_json::Value>,
    #[serde(default)]
    cwd: Option<serde_json::Value>,
    #[serde(default)]
    runtime_workspace_roots: Option<serde_json::Value>,
    #[serde(default)]
    instruction_sources: Option<serde_json::Value>,
    #[serde(default)]
    approval_policy: Option<serde_json::Value>,
    #[serde(default)]
    approvals_reviewer: Option<serde_json::Value>,
    #[serde(default)]
    sandbox: Option<serde_json::Value>,
    #[serde(default)]
    active_permission_profile: Option<serde_json::Value>,
    #[serde(default)]
    reasoning_effort: Option<serde_json::Value>,
    #[serde(default)]
    multi_agent_mode: Option<serde_json::Value>,
    #[serde(default)]
    pub initial_turns_page: Option<ThreadTurnsPageResponse>,
    #[serde(default)]
    turns_backwards_cursor: Option<String>,
    #[serde(default)]
    items_backwards_cursor: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ThreadForkResponse {
    pub thread: ThreadSnapshot,
    pub model: String,
    pub model_provider: String,
    #[serde(default)]
    service_tier: Option<serde_json::Value>,
    #[serde(default)]
    cwd: Option<serde_json::Value>,
    #[serde(default)]
    runtime_workspace_roots: Option<serde_json::Value>,
    #[serde(default)]
    instruction_sources: Option<serde_json::Value>,
    #[serde(default)]
    approval_policy: Option<serde_json::Value>,
    #[serde(default)]
    approvals_reviewer: Option<serde_json::Value>,
    #[serde(default)]
    sandbox: Option<serde_json::Value>,
    #[serde(default)]
    active_permission_profile: Option<serde_json::Value>,
    #[serde(default)]
    reasoning_effort: Option<serde_json::Value>,
    #[serde(default)]
    multi_agent_mode: Option<serde_json::Value>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
pub struct ThreadUnarchiveResponse {
    pub thread: ThreadSnapshot,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
pub struct ThreadRollbackResponse {
    pub thread: ThreadSnapshot,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSnapshot {
    pub id: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub preview: String,
    #[serde(default)]
    pub ephemeral: bool,
    #[serde(default)]
    pub model_provider: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub cwd: String,
    #[serde(default)]
    pub thread_source: Option<String>,
    #[serde(default)]
    pub updated_at: Option<i64>,
    #[serde(default)]
    pub recency_at: Option<i64>,
    #[serde(default)]
    pub turns: Vec<TurnSnapshot>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TurnStatus {
    Completed,
    Interrupted,
    Failed,
    InProgress,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TurnErrorSnapshot {
    pub message: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TurnSnapshot {
    pub id: String,
    #[serde(default)]
    pub items: Vec<ItemSnapshot>,
    pub status: TurnStatus,
    #[serde(default)]
    pub error: Option<TurnErrorSnapshot>,
    #[serde(default)]
    pub started_at: Option<i64>,
    #[serde(default)]
    pub completed_at: Option<i64>,
    #[serde(default)]
    pub duration_ms: Option<i64>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ItemSnapshot {
    pub id: String,
    pub body: ItemBody,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ItemExecutionStatus {
    InProgress,
    Completed,
    Failed,
    Declined,
    #[serde(other)]
    Unknown,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FileChangeKindSnapshot {
    Add,
    Delete,
    Update,
    #[serde(other)]
    Unknown,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FileUpdateSnapshot {
    pub path: String,
    pub kind: FileChangeKindSnapshot,
    pub diff: String,
    pub move_path: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CollabAgentStateSnapshot {
    pub thread_id: String,
    pub status: String,
    pub message: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ItemBody {
    UserInput {
        answers: Vec<(String, String)>,
    },
    UserMessage {
        text: String,
    },
    HookPrompt {
        text: String,
        hook_run_ids: Vec<String>,
    },
    AgentMessage {
        text: String,
    },
    Reasoning {
        summary: Vec<String>,
        content: Vec<String>,
    },
    CommandExecution {
        command: String,
        cwd: String,
        process_id: Option<String>,
        source: String,
        status: ItemExecutionStatus,
        command_actions: Vec<String>,
        aggregated_output: Option<String>,
        exit_code: Option<i64>,
        duration_ms: Option<i64>,
    },
    FileChange {
        changes: Vec<FileUpdateSnapshot>,
        status: ItemExecutionStatus,
    },
    McpToolCall {
        server: String,
        tool: String,
        status: ItemExecutionStatus,
        arguments: Option<String>,
        plugin_id: Option<String>,
        resource_uri: Option<String>,
        app_name: Option<String>,
        action_name: Option<String>,
        result: Option<String>,
        error: Option<String>,
        duration_ms: Option<i64>,
    },
    DynamicToolCall {
        namespace: Option<String>,
        tool: String,
        status: ItemExecutionStatus,
        arguments: Option<String>,
        result: Option<String>,
        success: Option<bool>,
        duration_ms: Option<i64>,
    },
    CollabAgentToolCall {
        tool: String,
        status: ItemExecutionStatus,
        sender_thread_id: String,
        receiver_thread_ids: Vec<String>,
        prompt: Option<String>,
        model: Option<String>,
        reasoning_effort: Option<String>,
        agent_states: Vec<CollabAgentStateSnapshot>,
    },
    SubAgentActivity {
        kind: String,
        agent_thread_id: String,
        agent_path: String,
    },
    WebSearch {
        query: String,
        action: Option<WebSearchActionSnapshot>,
    },
    Plan {
        text: String,
    },
    ImageView {
        path: String,
    },
    Sleep {
        duration_ms: i64,
    },
    ImageGeneration {
        status: String,
        revised_prompt: Option<String>,
        saved_path: Option<String>,
        result_available: bool,
    },
    EnteredReviewMode {
        review: String,
    },
    ExitedReviewMode {
        review: String,
    },
    ContextCompaction,
    Unknown {
        diagnostic_code: String,
    },
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase", tag = "type")]
pub enum WebSearchActionSnapshot {
    Search {
        #[serde(default)]
        query: Option<String>,
        #[serde(default, deserialize_with = "deserialize_nullable_vec")]
        queries: Vec<String>,
    },
    OpenPage {
        #[serde(default)]
        url: Option<String>,
    },
    FindInPage {
        #[serde(default)]
        url: Option<String>,
        #[serde(default)]
        pattern: Option<String>,
    },
    #[serde(other)]
    Other,
}

fn deserialize_nullable_vec<'de, D, T>(deserializer: D) -> Result<Vec<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Ok(Option::<Vec<T>>::deserialize(deserializer)?.unwrap_or_default())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawItem {
    id: String,
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    output: Option<Value>,
    #[serde(default)]
    text: String,
    #[serde(default)]
    fragments: Vec<RawHookPromptFragment>,
    #[serde(default)]
    content: Vec<Value>,
    #[serde(default)]
    summary: Vec<String>,
    #[serde(default)]
    command: String,
    #[serde(default)]
    cwd: String,
    #[serde(default)]
    status: Option<Value>,
    #[serde(default)]
    process_id: Option<String>,
    #[serde(default)]
    source: String,
    #[serde(default)]
    command_actions: Vec<RawCommandAction>,
    #[serde(default)]
    aggregated_output: Option<String>,
    #[serde(default)]
    exit_code: Option<i64>,
    #[serde(default)]
    namespace: Option<String>,
    #[serde(default)]
    server: String,
    #[serde(default)]
    tool: String,
    #[serde(default)]
    arguments: Option<Value>,
    #[serde(default)]
    app_context: Option<RawMcpAppContext>,
    #[serde(default)]
    plugin_id: Option<String>,
    #[serde(default)]
    error: Option<RawToolError>,
    #[serde(default)]
    content_items: Vec<RawDynamicToolContent>,
    #[serde(default)]
    success: Option<bool>,
    #[serde(default)]
    changes: Vec<RawFileUpdate>,
    #[serde(default)]
    sender_thread_id: String,
    #[serde(default)]
    receiver_thread_ids: Vec<String>,
    #[serde(default)]
    prompt: Option<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    reasoning_effort: Option<String>,
    #[serde(default)]
    agents_states: BTreeMap<String, RawCollabAgentState>,
    #[serde(default, rename = "kind")]
    activity_kind: String,
    #[serde(default)]
    agent_thread_id: String,
    #[serde(default)]
    agent_path: String,
    #[serde(default)]
    query: String,
    #[serde(default)]
    action: Option<WebSearchActionSnapshot>,
    #[serde(default)]
    path: String,
    #[serde(default)]
    duration_ms: Option<i64>,
    #[serde(default)]
    revised_prompt: Option<String>,
    #[serde(default)]
    saved_path: Option<String>,
    #[serde(default)]
    result: Option<Value>,
    #[serde(default)]
    review: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawHookPromptFragment {
    text: String,
    hook_run_id: String,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum RawCommandAction {
    Read {
        name: String,
        path: String,
    },
    ListFiles {
        path: Option<String>,
    },
    Search {
        query: Option<String>,
        path: Option<String>,
    },
    #[serde(other)]
    Unknown,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawFileUpdate {
    path: String,
    kind: RawFileChangeKind,
    diff: String,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum RawFileChangeKind {
    Add,
    Delete,
    Update {
        #[serde(default)]
        move_path: Option<String>,
    },
    #[serde(other)]
    Unknown,
}

impl From<RawFileUpdate> for FileUpdateSnapshot {
    fn from(value: RawFileUpdate) -> Self {
        let (kind, move_path) = match value.kind {
            RawFileChangeKind::Add => (FileChangeKindSnapshot::Add, None),
            RawFileChangeKind::Delete => (FileChangeKindSnapshot::Delete, None),
            RawFileChangeKind::Update { move_path } => (FileChangeKindSnapshot::Update, move_path),
            RawFileChangeKind::Unknown => (FileChangeKindSnapshot::Unknown, None),
        };
        Self {
            path: value.path,
            kind,
            diff: value.diff,
            move_path,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawMcpAppContext {
    #[serde(default)]
    resource_uri: Option<String>,
    #[serde(default)]
    app_name: Option<String>,
    #[serde(default)]
    action_name: Option<String>,
}

#[derive(Deserialize)]
struct RawToolError {
    message: String,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum RawDynamicToolContent {
    InputText {
        text: String,
    },
    InputImage {
        #[serde(rename = "imageUrl")]
        _image_url: String,
    },
    #[serde(other)]
    Other,
}

#[derive(Deserialize)]
struct RawCollabAgentState {
    status: Value,
    #[serde(default)]
    message: Option<String>,
}

impl<'de> Deserialize<'de> for ItemSnapshot {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let raw = RawItem::deserialize(deserializer)?;
        let body = match raw.kind.as_str() {
            "userMessage" => ItemBody::UserMessage {
                text: user_message_text(&raw.content),
            },
            "hookPrompt" => ItemBody::HookPrompt {
                text: raw
                    .fragments
                    .iter()
                    .map(|fragment| fragment.text.as_str())
                    .collect::<Vec<_>>()
                    .join("\n"),
                hook_run_ids: raw
                    .fragments
                    .into_iter()
                    .map(|fragment| fragment.hook_run_id)
                    .collect(),
            },
            "agentMessage" => ItemBody::AgentMessage { text: raw.text },
            "reasoning" => ItemBody::Reasoning {
                summary: raw.summary,
                content: raw
                    .content
                    .iter()
                    .filter_map(|entry| entry.as_str().map(str::to_owned))
                    .collect(),
            },
            "commandExecution" => ItemBody::CommandExecution {
                command: raw.command,
                cwd: raw.cwd,
                process_id: raw.process_id,
                source: if raw.source.is_empty() {
                    "unknown".to_string()
                } else {
                    raw.source
                },
                status: execution_status(raw.status),
                command_actions: raw
                    .command_actions
                    .into_iter()
                    .map(command_action_summary)
                    .collect(),
                aggregated_output: raw.aggregated_output,
                exit_code: raw.exit_code,
                duration_ms: raw.duration_ms,
            },
            "fileChange" => ItemBody::FileChange {
                changes: raw.changes.into_iter().map(Into::into).collect(),
                status: execution_status(raw.status),
            },
            "mcpToolCall" => {
                let app_context = raw.app_context.unwrap_or(RawMcpAppContext {
                    resource_uri: None,
                    app_name: None,
                    action_name: None,
                });
                ItemBody::McpToolCall {
                    server: raw.server,
                    tool: raw.tool,
                    status: execution_status(raw.status),
                    arguments: raw.arguments.as_ref().and_then(safe_json_text),
                    plugin_id: raw.plugin_id,
                    resource_uri: app_context.resource_uri,
                    app_name: app_context.app_name,
                    action_name: app_context.action_name,
                    result: raw.result.as_ref().and_then(mcp_result_text),
                    error: raw.error.map(|error| error.message),
                    duration_ms: raw.duration_ms,
                }
            }
            "functionCallOutput" if raw.name == "request_user_input" => {
                match raw.output.as_ref().and_then(user_input_history::answers) {
                    Some(answers) => ItemBody::UserInput { answers },
                    None => ItemBody::Unknown {
                        diagnostic_code: "invalid_user_input_history".to_string(),
                    },
                }
            }
            "dynamicToolCall" => ItemBody::DynamicToolCall {
                namespace: raw.namespace,
                tool: raw.tool,
                status: execution_status(raw.status),
                arguments: raw.arguments.as_ref().and_then(safe_json_keys_text),
                result: dynamic_result_text(raw.content_items),
                success: raw.success,
                duration_ms: raw.duration_ms,
            },
            "collabAgentToolCall" => ItemBody::CollabAgentToolCall {
                tool: raw.tool,
                status: execution_status(raw.status),
                sender_thread_id: raw.sender_thread_id,
                receiver_thread_ids: raw.receiver_thread_ids,
                prompt: raw.prompt,
                model: raw.model,
                reasoning_effort: raw.reasoning_effort,
                agent_states: raw
                    .agents_states
                    .into_iter()
                    .map(|(thread_id, state)| CollabAgentStateSnapshot {
                        thread_id,
                        status: value_name(Some(state.status)),
                        message: state.message,
                    })
                    .collect(),
            },
            "subAgentActivity" => ItemBody::SubAgentActivity {
                kind: raw.activity_kind,
                agent_thread_id: raw.agent_thread_id,
                agent_path: raw.agent_path,
            },
            "webSearch" => ItemBody::WebSearch {
                query: raw.query,
                action: raw.action,
            },
            "plan" => ItemBody::Plan { text: raw.text },
            "imageView" => ItemBody::ImageView { path: raw.path },
            "sleep" => ItemBody::Sleep {
                duration_ms: raw.duration_ms.unwrap_or_default(),
            },
            "imageGeneration" => ItemBody::ImageGeneration {
                status: value_name(raw.status),
                revised_prompt: raw.revised_prompt,
                saved_path: raw.saved_path,
                result_available: raw.result.is_some(),
            },
            "enteredReviewMode" => ItemBody::EnteredReviewMode { review: raw.review },
            "exitedReviewMode" => ItemBody::ExitedReviewMode { review: raw.review },
            "contextCompaction" => ItemBody::ContextCompaction,
            _ => ItemBody::Unknown {
                diagnostic_code: "unsupported_item_type".to_string(),
            },
        };
        Ok(Self { id: raw.id, body })
    }
}

fn execution_status(value: Option<Value>) -> ItemExecutionStatus {
    match value_name(value).as_str() {
        "inProgress" => ItemExecutionStatus::InProgress,
        "completed" => ItemExecutionStatus::Completed,
        "failed" => ItemExecutionStatus::Failed,
        "declined" => ItemExecutionStatus::Declined,
        _ => ItemExecutionStatus::Unknown,
    }
}

fn command_action_summary(action: RawCommandAction) -> String {
    match action {
        RawCommandAction::Read { name, path } => format!("read {name} at {path}"),
        RawCommandAction::ListFiles { path } => path
            .map(|path| format!("list files in {path}"))
            .unwrap_or_else(|| "list files".to_string()),
        RawCommandAction::Search { query, path } => match (query, path) {
            (Some(query), Some(path)) => format!("search {query} in {path}"),
            (Some(query), None) => format!("search {query}"),
            (None, Some(path)) => format!("search in {path}"),
            (None, None) => "search".to_string(),
        },
        RawCommandAction::Unknown => "other command action".to_string(),
    }
}

fn dynamic_result_text(items: Vec<RawDynamicToolContent>) -> Option<String> {
    let parts: Vec<String> = items
        .into_iter()
        .map(|item| match item {
            RawDynamicToolContent::InputText { text } => text,
            RawDynamicToolContent::InputImage { .. } => "[image output]".to_string(),
            RawDynamicToolContent::Other => "[unsupported output]".to_string(),
        })
        .collect();
    (!parts.is_empty()).then(|| bounded_text(parts.join("\n")))
}

fn mcp_result_text(value: &Value) -> Option<String> {
    let mut parts = Vec::new();
    if let Some(content) = value.get("content").and_then(Value::as_array) {
        parts.extend(content.iter().filter_map(mcp_text_content));
    }
    if let Some(structured) = value.get("structuredContent")
        && !structured.is_null()
        && let Some(structured) = sanitize_mcp_json(structured, 0)
        && let Ok(text) = serde_json::to_string_pretty(&structured)
    {
        parts.push(text);
    }
    (!parts.is_empty()).then(|| bounded_text(parts.join("\n")))
}

fn mcp_text_content(value: &Value) -> Option<String> {
    let value = value.as_object()?;
    if value.get("type").and_then(Value::as_str) != Some("text") {
        return None;
    }
    safe_mcp_text(value.get("text")?.as_str()?)
}

fn safe_mcp_text(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() || is_data_url(trimmed) || looks_like_base64(trimmed) {
        return None;
    }
    Some(bounded_text(value.to_string()))
}

fn sanitize_mcp_json(value: &Value, depth: usize) -> Option<Value> {
    const MAX_DEPTH: usize = 6;
    const MAX_COLLECTION_ITEMS: usize = 40;
    if depth >= MAX_DEPTH {
        return Some(Value::String("[truncated]".to_string()));
    }
    match value {
        Value::Array(values) => Some(Value::Array(
            values
                .iter()
                .take(MAX_COLLECTION_ITEMS)
                .filter_map(|value| sanitize_mcp_json(value, depth + 1))
                .collect(),
        )),
        Value::Object(values) => {
            if values
                .get("type")
                .and_then(Value::as_str)
                .is_some_and(is_mcp_media_type)
            {
                return None;
            }
            Some(Value::Object(
                values
                    .iter()
                    .filter(|(key, _)| key.as_str() != "_meta" && !is_mcp_payload_key(key.as_str()))
                    .take(MAX_COLLECTION_ITEMS)
                    .filter_map(|(key, value)| {
                        let value = if sensitive_json_key(key) {
                            Some(Value::String("[REDACTED]".to_string()))
                        } else {
                            sanitize_mcp_json(value, depth + 1)
                        }?;
                        Some((key.clone(), value))
                    })
                    .collect(),
            ))
        }
        Value::String(value) => safe_mcp_text(value).map(Value::String),
        _ => Some(value.clone()),
    }
}

fn is_mcp_media_type(value: &str) -> bool {
    matches!(
        value.to_ascii_lowercase().as_str(),
        "image" | "audio" | "blob"
    )
}

fn is_mcp_payload_key(key: &str) -> bool {
    matches!(
        normalize_ascii_key(key).as_str(),
        "data" | "blob" | "bytes" | "base64" | "image" | "imageurl" | "audio"
    )
}

fn is_data_url(value: &str) -> bool {
    value
        .get(..5)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("data:"))
}

fn looks_like_base64(value: &str) -> bool {
    const MIN_BASE64_PAYLOAD_CHARS: usize = 64;
    let bytes: Vec<u8> = value
        .bytes()
        .filter(|byte| !byte.is_ascii_whitespace())
        .collect();
    bytes.len() >= MIN_BASE64_PAYLOAD_CHARS
        && bytes.len().is_multiple_of(4)
        && bytes.iter().all(|byte| {
            byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/' | b'=' | b'-' | b'_')
        })
}

fn safe_json_text(value: &Value) -> Option<String> {
    if value.is_null() {
        return None;
    }
    serde_json::to_string_pretty(&sanitize_json(value, 0))
        .ok()
        .map(bounded_text)
}

fn safe_json_keys_text(value: &Value) -> Option<String> {
    let keys = value
        .as_object()?
        .keys()
        .take(40)
        .cloned()
        .collect::<Vec<_>>();
    (!keys.is_empty()).then(|| bounded_text(keys.join(", ")))
}

fn sanitize_json(value: &Value, depth: usize) -> Value {
    const MAX_DEPTH: usize = 6;
    const MAX_COLLECTION_ITEMS: usize = 40;
    if depth >= MAX_DEPTH {
        return Value::String("[truncated]".to_string());
    }
    match value {
        Value::Array(values) => Value::Array(
            values
                .iter()
                .take(MAX_COLLECTION_ITEMS)
                .map(|value| sanitize_json(value, depth + 1))
                .collect(),
        ),
        Value::Object(values) => Value::Object(
            values
                .iter()
                .filter(|(key, _)| key.as_str() != "_meta")
                .take(MAX_COLLECTION_ITEMS)
                .map(|(key, value)| {
                    let value = if sensitive_json_key(key) {
                        Value::String("[REDACTED]".to_string())
                    } else {
                        sanitize_json(value, depth + 1)
                    };
                    (key.clone(), value)
                })
                .collect(),
        ),
        Value::String(value) => Value::String(bounded_text(value.clone())),
        _ => value.clone(),
    }
}

fn sensitive_json_key(key: &str) -> bool {
    // Only ASCII alphanumerics contribute to the comparison. Every other
    // codepoint, including Unicode letters and punctuation, is a separator.
    let normalized = normalize_ascii_key(key);
    [
        "password",
        "secret",
        "token",
        "authorization",
        "authkey",
        "apikey",
        "credential",
        "cookie",
    ]
    .iter()
    .any(|part| normalized.contains(part))
}

fn normalize_ascii_key(key: &str) -> String {
    key.chars()
        .filter(|character| character.is_ascii_alphanumeric())
        .map(|character| character.to_ascii_lowercase())
        .collect()
}

fn bounded_text(value: String) -> String {
    const MAX_DISPLAY_CHARS: usize = 8_000;
    const TRUNCATION_MARKER: &str = "\n[truncated]";
    if value.chars().count() <= MAX_DISPLAY_CHARS {
        return value;
    }
    let content_limit = MAX_DISPLAY_CHARS - TRUNCATION_MARKER.chars().count();
    let mut truncated: String = value.chars().take(content_limit).collect();
    truncated.push_str(TRUNCATION_MARKER);
    truncated
}

fn user_message_text(content: &[Value]) -> String {
    content
        .iter()
        .filter(|entry| entry.get("type").and_then(Value::as_str) == Some("text"))
        .filter_map(|entry| entry.get("text").and_then(Value::as_str))
        .collect::<Vec<_>>()
        .join("\n")
}

fn value_name(value: Option<Value>) -> String {
    match value {
        Some(Value::String(value)) => value,
        Some(Value::Object(value)) => value
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_string(),
        _ => "unknown".to_string(),
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillReferenceSnapshot {
    pub id: String,
    pub version: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSkillDefaultsReadParams {
    pub thread_id: String,
}

impl ThreadSkillDefaultsReadParams {
    pub fn new(thread_id: impl Into<String>) -> Self {
        Self {
            thread_id: thread_id.into(),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSkillDefaultsSnapshot {
    pub thread_id: String,
    pub revision: i64,
    #[serde(default)]
    pub skills: Vec<SkillReferenceSnapshot>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSkillDefaultsUpdateParams {
    pub thread_id: String,
    pub expected_revision: i64,
    pub skills: Vec<SkillReferenceSnapshot>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalCapabilitySnapshot {
    pub plugin_id: String,
    pub version: String,
    pub capability_root_id: String,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum CapabilityPackageKind {
    Skill,
    InternalSkill,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum CapabilityDelivery {
    PublicBundled,
    PrivateEncrypted,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum CapabilityExposure {
    /// Offered to the user.
    User,
    Internal,
    /// Owned by one product surface, which resolves and prewarms it by id. It must not appear in
    /// any list a user chooses from.
    Reserved,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum CapabilityInvocationPolicy {
    Implicit,
    ExplicitOnly,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CapabilityMetadataSnapshot {
    pub display_name: String,
    pub description: String,
    pub short_description: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CapabilityPackageSnapshot {
    pub id: String,
    pub version: String,
    pub kind: CapabilityPackageKind,
    pub delivery: CapabilityDelivery,
    pub origin: String,
    pub exposure: CapabilityExposure,
    pub metadata: CapabilityMetadataSnapshot,
    pub invocation_policy: CapabilityInvocationPolicy,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CapabilityCatalogListResponse {
    pub packages: Vec<CapabilityPackageSnapshot>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CapabilityPrewarmParams {
    pub releases: Vec<SkillReferenceSnapshot>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CapabilityPrewarmResponse {
    pub ready: Vec<SkillReferenceSnapshot>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionProfileListParams {
    pub cwd: String,
    pub limit: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct PermissionProfileSummary {
    pub id: String,
    pub description: Option<String>,
    pub allowed: bool,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct PermissionProfileListResponse {
    pub data: Vec<PermissionProfileSummary>,
    pub next_cursor: Option<String>,
}

#[derive(Clone, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalystTurnStartParams {
    pub client_request_id: String,
    pub thread_id: String,
    pub placement_revision: i32,
    pub prompt: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<TurnAttachmentSnapshot>,
    pub explicit_skills: Vec<SkillReferenceSnapshot>,
    pub external_capabilities: Vec<ExternalCapabilitySnapshot>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum TurnAttachmentKindSnapshot {
    #[default]
    File,
    Image,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TurnAttachmentEntryKindSnapshot {
    #[default]
    File,
    Directory,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct TurnAttachmentSnapshot {
    pub name: String,
    pub path: String,
    pub kind: TurnAttachmentKindSnapshot,
    #[serde(default, skip_serializing_if = "is_file_entry_kind")]
    pub entry_kind: TurnAttachmentEntryKindSnapshot,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub files: Vec<TurnAttachmentSnapshot>,
}

fn is_file_entry_kind(value: &TurnAttachmentEntryKindSnapshot) -> bool {
    *value == TurnAttachmentEntryKindSnapshot::File
}

#[derive(Clone, Debug, Eq, PartialEq, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct TurnInputSnapshot {
    pub client_request_id: String,
    pub thread_id: String,
    pub turn_id: String,
    pub attachments: Vec<TurnAttachmentSnapshot>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct TurnInputsListParams {
    pub thread_id: String,
    pub turn_ids: Vec<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct TurnInputsListResponse {
    pub inputs: Vec<TurnInputSnapshot>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationThreadStartParams {
    pub client_request_id: String,
    pub request_digest: String,
    pub model: String,
    pub model_provider: String,
    pub cwd: String,
    pub permission_profile_id: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AutomationThreadStartResponse {
    pub client_request_id: String,
    pub thread_id: String,
    pub recovered: bool,
}

impl CatalystTurnStartParams {
    pub fn plain(
        client_request_id: impl Into<String>,
        thread_id: impl Into<String>,
        placement_revision: i32,
        prompt: impl Into<String>,
    ) -> Self {
        Self {
            client_request_id: client_request_id.into(),
            thread_id: thread_id.into(),
            placement_revision,
            prompt: prompt.into(),
            attachments: Vec::new(),
            explicit_skills: Vec::new(),
            external_capabilities: Vec::new(),
        }
    }
}

impl fmt::Debug for CatalystTurnStartParams {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("CatalystTurnStartParams")
            .field("client_request_id", &self.client_request_id)
            .field("thread_id", &self.thread_id)
            .field("placement_revision", &self.placement_revision)
            .field("prompt", &"[REDACTED]")
            .field("attachment_count", &self.attachments.len())
            .field("explicit_skill_count", &self.explicit_skills.len())
            .field(
                "external_capability_count",
                &self.external_capabilities.len(),
            )
            .finish()
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CatalystTurnStartResponse {
    pub client_request_id: String,
    pub thread_id: String,
    pub turn_id: String,
    pub presentation: TurnPresentationSnapshot,
    pub input: TurnInputSnapshot,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TurnPresentationSnapshot {
    pub turn_id: String,
    pub visible_skills: Vec<TurnPresentationVisibleSkillSnapshot>,
    pub selected_skills: Vec<TurnPresentationSelectedSkillSnapshot>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TurnPresentationVisibleSkillSnapshot {
    pub id: String,
    pub version: String,
    pub display_name: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TurnPresentationSelectedSkillSnapshot {
    pub id: String,
    pub version: String,
    pub display_name: String,
    pub source: String,
}

#[derive(Clone, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnSteerParams {
    thread_id: String,
    input: Vec<TurnSteerTextInput>,
    expected_turn_id: String,
}

impl TurnSteerParams {
    pub fn text(
        thread_id: impl Into<String>,
        expected_turn_id: impl Into<String>,
        prompt: impl Into<String>,
    ) -> Self {
        Self {
            thread_id: thread_id.into(),
            input: vec![TurnSteerTextInput {
                input_type: "text",
                text: prompt.into(),
                text_elements: Vec::new(),
            }],
            expected_turn_id: expected_turn_id.into(),
        }
    }
}

impl fmt::Debug for TurnSteerParams {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("TurnSteerParams")
            .field("thread_id", &self.thread_id)
            .field("expected_turn_id", &self.expected_turn_id)
            .field("prompt", &"[REDACTED]")
            .finish()
    }
}

#[derive(Clone, Eq, PartialEq, Serialize)]
struct TurnSteerTextInput {
    #[serde(rename = "type")]
    input_type: &'static str,
    text: String,
    #[serde(rename = "text_elements")]
    text_elements: Vec<()>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TurnSteerResponse {
    pub turn_id: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnInterruptParams {
    pub thread_id: String,
    pub turn_id: String,
}

/// One slice of a `thread/tokenUsage/updated` payload. The runtime reports two of
/// these per notification and they mean different things — see the field docs on
/// [`ConversationNotification::TokenUsageUpdated`].
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct TokenUsageCounts {
    /// Full prompt size, inclusive of `cached_input_tokens`.
    pub input_tokens: i64,
    pub cached_input_tokens: i64,
    pub output_tokens: i64,
    pub reasoning_output_tokens: i64,
}

#[derive(Clone, Debug, PartialEq)]
pub enum ConversationNotification {
    ThreadStarted {
        thread: ThreadSnapshot,
    },
    ThreadSettingsUpdated {
        thread_id: String,
        model: String,
        model_provider: String,
        reasoning_effort: Option<String>,
    },
    TurnStarted {
        thread_id: String,
        turn: TurnSnapshot,
    },
    ItemStarted {
        thread_id: String,
        turn_id: String,
        item: ItemSnapshot,
    },
    AgentMessageDelta {
        thread_id: String,
        turn_id: String,
        item_id: String,
        delta: String,
    },
    PlanDelta {
        thread_id: String,
        turn_id: String,
        item_id: String,
        delta: String,
    },
    CommandOutputDelta {
        thread_id: String,
        turn_id: String,
        item_id: String,
        delta: String,
    },
    TerminalInteraction {
        thread_id: String,
        turn_id: String,
        item_id: String,
        process_id: String,
    },
    FilePatchUpdated {
        thread_id: String,
        turn_id: String,
        item_id: String,
        changes: Vec<FileUpdateSnapshot>,
    },
    McpProgress {
        thread_id: String,
        turn_id: String,
        item_id: String,
        message: String,
    },
    ReasoningSummaryDelta {
        thread_id: String,
        turn_id: String,
        item_id: String,
        delta: String,
        summary_index: usize,
    },
    ReasoningContentDelta {
        thread_id: String,
        turn_id: String,
        item_id: String,
        delta: String,
        content_index: usize,
    },
    ItemCompleted {
        thread_id: String,
        turn_id: String,
        item: ItemSnapshot,
    },
    TurnCompleted {
        thread_id: String,
        turn: TurnSnapshot,
    },
    ThreadCompacted {
        thread_id: String,
        turn_id: String,
    },
    ThreadNameUpdated {
        thread_id: String,
        name: Option<String>,
    },
    ThreadArchived {
        thread_id: String,
    },
    ThreadUnarchived {
        thread_id: String,
    },
    TokenUsageUpdated {
        thread_id: String,
        turn_id: String,
        active_context_tokens: i64,
        /// Usage of the single most recent model call. NOT cumulative: a turn that
        /// makes N model calls emits N of these, and every one of them is billed in
        /// full. Correct for the context-window gauge, wrong for billing.
        last: TokenUsageCounts,
        /// Running sum of every model call on the thread. Monotonic, so per-turn
        /// billable usage is the difference between its value at turn end and at
        /// turn start. The one exception is compaction, which rewrites it to the
        /// context-window size and zeroes the components.
        total: TokenUsageCounts,
        model_context_window: Option<i64>,
    },
    /// A codex `error` notification carrying a terminal failure for a turn. Some error paths emit only
    /// this and no `turn/completed` (the error happens with no active turn task), so the projection
    /// uses a non-retryable one to fail an otherwise-stuck InProgress turn. Idempotent with
    /// `TurnCompleted` — whichever arrives first terminates the turn.
    TurnError {
        thread_id: String,
        turn_id: String,
        message: String,
        will_retry: bool,
    },
}

impl ConversationNotification {
    pub fn decode(method: &str, params: Value) -> Result<Option<Self>, ProtocolDecodeError> {
        match method {
            "thread/settings/updated" => {
                let value: ThreadSettingsUpdatedEvent = decode(params)?;
                Ok(Some(Self::ThreadSettingsUpdated {
                    thread_id: value.thread_id,
                    model: value.thread_settings.model,
                    model_provider: value.thread_settings.model_provider,
                    reasoning_effort: value.thread_settings.effort,
                }))
            }
            "thread/started" => {
                let value: ThreadEvent = decode(params)?;
                Ok(Some(Self::ThreadStarted {
                    thread: value.thread,
                }))
            }
            "turn/started" => {
                let value: TurnEvent = decode(params)?;
                Ok(Some(Self::TurnStarted {
                    thread_id: value.thread_id,
                    turn: value.turn,
                }))
            }
            "item/started" => {
                let value: ItemEvent = decode(params)?;
                Ok(Some(Self::ItemStarted {
                    thread_id: value.thread_id,
                    turn_id: value.turn_id,
                    item: value.item,
                }))
            }
            "item/agentMessage/delta" => {
                let value: TextDelta = decode(params)?;
                Ok(Some(Self::AgentMessageDelta {
                    thread_id: value.thread_id,
                    turn_id: value.turn_id,
                    item_id: value.item_id,
                    delta: value.delta,
                }))
            }
            "item/plan/delta" => {
                let value: TextDelta = decode(params)?;
                Ok(Some(Self::PlanDelta {
                    thread_id: value.thread_id,
                    turn_id: value.turn_id,
                    item_id: value.item_id,
                    delta: value.delta,
                }))
            }
            "item/commandExecution/outputDelta" => {
                let value: TextDelta = decode(params)?;
                Ok(Some(Self::CommandOutputDelta {
                    thread_id: value.thread_id,
                    turn_id: value.turn_id,
                    item_id: value.item_id,
                    delta: value.delta,
                }))
            }
            "item/commandExecution/terminalInteraction" => {
                let value: TerminalInteractionEvent = decode(params)?;
                Ok(Some(Self::TerminalInteraction {
                    thread_id: value.thread_id,
                    turn_id: value.turn_id,
                    item_id: value.item_id,
                    process_id: value.process_id,
                }))
            }
            "item/fileChange/patchUpdated" => {
                let value: FilePatchUpdatedEvent = decode(params)?;
                Ok(Some(Self::FilePatchUpdated {
                    thread_id: value.thread_id,
                    turn_id: value.turn_id,
                    item_id: value.item_id,
                    changes: value.changes.into_iter().map(Into::into).collect(),
                }))
            }
            "item/mcpToolCall/progress" => {
                let value: McpProgressEvent = decode(params)?;
                Ok(Some(Self::McpProgress {
                    thread_id: value.thread_id,
                    turn_id: value.turn_id,
                    item_id: value.item_id,
                    message: bounded_text(value.message),
                }))
            }
            "item/reasoning/summaryTextDelta" => {
                let value: IndexedDelta = decode(params)?;
                Ok(Some(Self::ReasoningSummaryDelta {
                    thread_id: value.thread_id,
                    turn_id: value.turn_id,
                    item_id: value.item_id,
                    delta: value.delta,
                    summary_index: value.summary_index.ok_or(ProtocolDecodeError)?,
                }))
            }
            "item/reasoning/textDelta" => {
                let value: IndexedDelta = decode(params)?;
                Ok(Some(Self::ReasoningContentDelta {
                    thread_id: value.thread_id,
                    turn_id: value.turn_id,
                    item_id: value.item_id,
                    delta: value.delta,
                    content_index: value.content_index.ok_or(ProtocolDecodeError)?,
                }))
            }
            "item/completed" => {
                let value: ItemEvent = decode(params)?;
                Ok(Some(Self::ItemCompleted {
                    thread_id: value.thread_id,
                    turn_id: value.turn_id,
                    item: value.item,
                }))
            }
            "turn/completed" => {
                let value: TurnEvent = decode(params)?;
                Ok(Some(Self::TurnCompleted {
                    thread_id: value.thread_id,
                    turn: value.turn,
                }))
            }
            "thread/compacted" => {
                let value: ThreadCompactedEvent = decode(params)?;
                Ok(Some(Self::ThreadCompacted {
                    thread_id: value.thread_id,
                    turn_id: value.turn_id,
                }))
            }
            "thread/name/updated" => {
                let value: ThreadNameUpdatedEvent = decode(params)?;
                Ok(Some(Self::ThreadNameUpdated {
                    thread_id: value.thread_id,
                    name: value.thread_name,
                }))
            }
            "thread/archived" => {
                let value: ThreadIdEvent = decode(params)?;
                Ok(Some(Self::ThreadArchived {
                    thread_id: value.thread_id,
                }))
            }
            "thread/unarchived" => {
                let value: ThreadIdEvent = decode(params)?;
                Ok(Some(Self::ThreadUnarchived {
                    thread_id: value.thread_id,
                }))
            }
            "thread/tokenUsage/updated" => {
                let value: ThreadTokenUsageUpdatedEvent = decode(params)?;
                Ok(Some(Self::TokenUsageUpdated {
                    thread_id: value.thread_id,
                    turn_id: value.turn_id,
                    active_context_tokens: value.token_usage.last.total_tokens,
                    last: value.token_usage.last.into(),
                    total: value.token_usage.total.into(),
                    model_context_window: value.token_usage.model_context_window,
                }))
            }
            "error" => {
                let value: ErrorNotificationEvent = decode(params)?;
                match (value.thread_id, value.turn_id) {
                    (Some(thread_id), Some(turn_id)) => Ok(Some(Self::TurnError {
                        thread_id,
                        turn_id,
                        message: bounded_text(value.error.message),
                        will_retry: value.will_retry,
                    })),
                    // A global error not tied to a turn — there is no InProgress turn to terminate.
                    _ => Ok(None),
                }
            }
            _ => Ok(None),
        }
    }
}

// codex `error` notification payload (app-server v2 ErrorNotification). Deliberately lenient (no
// deny_unknown_fields) since the nested TurnError may carry extra fields we don't need.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ErrorNotificationEvent {
    #[serde(default)]
    thread_id: Option<String>,
    #[serde(default)]
    turn_id: Option<String>,
    #[serde(default)]
    will_retry: bool,
    error: ErrorNotificationBody,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ErrorNotificationBody {
    #[serde(default)]
    message: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ThreadSettingsUpdatedEvent {
    thread_id: String,
    thread_settings: ThreadSettingsEvent,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[allow(dead_code)]
struct ThreadSettingsEvent {
    model: String,
    model_provider: String,
    #[serde(default)]
    cwd: Option<Value>,
    #[serde(default)]
    approval_policy: Option<Value>,
    #[serde(default)]
    approvals_reviewer: Option<Value>,
    #[serde(default)]
    sandbox_policy: Option<Value>,
    #[serde(default)]
    active_permission_profile: Option<Value>,
    #[serde(default)]
    service_tier: Option<Value>,
    #[serde(default)]
    effort: Option<String>,
    #[serde(default)]
    summary: Option<Value>,
    #[serde(default)]
    collaboration_mode: Option<Value>,
    #[serde(default)]
    multi_agent_mode: Option<Value>,
    #[serde(default)]
    personality: Option<Value>,
}

#[derive(Deserialize)]
struct ThreadEvent {
    thread: ThreadSnapshot,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThreadIdEvent {
    thread_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThreadNameUpdatedEvent {
    thread_id: String,
    #[serde(default)]
    thread_name: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TurnEvent {
    thread_id: String,
    turn: TurnSnapshot,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ItemEvent {
    thread_id: String,
    turn_id: String,
    item: ItemSnapshot,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TextDelta {
    thread_id: String,
    turn_id: String,
    item_id: String,
    delta: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct IndexedDelta {
    thread_id: String,
    turn_id: String,
    item_id: String,
    delta: String,
    #[serde(default)]
    summary_index: Option<usize>,
    #[serde(default)]
    content_index: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TerminalInteractionEvent {
    thread_id: String,
    turn_id: String,
    item_id: String,
    process_id: String,
    #[serde(rename = "stdin")]
    _stdin: serde::de::IgnoredAny,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FilePatchUpdatedEvent {
    thread_id: String,
    turn_id: String,
    item_id: String,
    changes: Vec<RawFileUpdate>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct McpProgressEvent {
    thread_id: String,
    turn_id: String,
    item_id: String,
    message: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThreadCompactedEvent {
    thread_id: String,
    turn_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThreadTokenUsageUpdatedEvent {
    thread_id: String,
    turn_id: String,
    token_usage: ThreadTokenUsage,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThreadTokenUsage {
    total: TokenUsageBreakdown,
    last: TokenUsageBreakdown,
    model_context_window: Option<i64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TokenUsageBreakdown {
    total_tokens: i64,
    input_tokens: i64,
    cached_input_tokens: i64,
    output_tokens: i64,
    reasoning_output_tokens: i64,
}

impl From<TokenUsageBreakdown> for TokenUsageCounts {
    fn from(value: TokenUsageBreakdown) -> Self {
        Self {
            input_tokens: value.input_tokens,
            cached_input_tokens: value.cached_input_tokens,
            output_tokens: value.output_tokens,
            reasoning_output_tokens: value.reasoning_output_tokens,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum InteractionRequest {
    CommandApproval(CommandApprovalRequest),
    FileApproval(FileApprovalRequest),
    UserInput(UserInputRequest),
    PermissionApproval(PermissionApprovalRequest),
    McpElicitation(McpElicitationRequest),
    LegacyCommandApproval(CommandApprovalRequest),
    LegacyFileApproval(FileApprovalRequest),
}

impl InteractionRequest {
    pub fn decode(method: &str, params: Value) -> Result<Option<Self>, ProtocolDecodeError> {
        match method {
            "item/commandExecution/requestApproval" => {
                Ok(Some(Self::CommandApproval(decode(params)?)))
            }
            "item/fileChange/requestApproval" => Ok(Some(Self::FileApproval(decode(params)?))),
            "item/tool/requestUserInput" => Ok(Some(Self::UserInput(decode(params)?))),
            "item/permissions/requestApproval" => {
                Ok(Some(Self::PermissionApproval(permission_request(params)?)))
            }
            "mcpServer/elicitation/request" => {
                Ok(Some(Self::McpElicitation(elicitation_request(params)?)))
            }
            "execCommandApproval" => Ok(Some(Self::LegacyCommandApproval(legacy_command_request(
                params,
            )?))),
            "applyPatchApproval" => {
                Ok(Some(Self::LegacyFileApproval(legacy_file_request(params)?)))
            }
            _ => Ok(None),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CommandApprovalRequest {
    pub thread_id: String,
    pub turn_id: String,
    pub item_id: String,
    pub command: Option<String>,
    pub cwd: Option<String>,
    pub reason: Option<String>,
    #[serde(
        rename = "availableDecisions",
        default = "default_approval_choices",
        deserialize_with = "deserialize_approval_choices"
    )]
    pub approval_choices: Vec<ApprovalChoice>,
    #[serde(
        rename = "additionalPermissions",
        default,
        deserialize_with = "deserialize_permission_summary"
    )]
    pub additional_permissions: PermissionSummary,
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct PermissionSummary {
    pub requested_network: Option<bool>,
    pub read_paths: Vec<String>,
    pub write_paths: Vec<String>,
}

fn deserialize_permission_summary<'de, D>(deserializer: D) -> Result<PermissionSummary, D::Error>
where
    D: Deserializer<'de>,
{
    Ok(Option::<Value>::deserialize(deserializer)?
        .as_ref()
        .map(permission_summary)
        .unwrap_or_default())
}

#[derive(Clone, Eq, PartialEq)]
pub struct ApprovalChoice {
    pub id: String,
    pub result: Value,
    pub persistence_match: Option<ApprovalPersistenceMatch>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ApprovalPersistenceMatch {
    ExecPolicy {
        pattern: Vec<String>,
    },
    NetworkPolicy {
        host: String,
        action: NetworkPolicyAction,
    },
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum NetworkPolicyAction {
    Allow,
    Deny,
}

impl fmt::Debug for ApprovalChoice {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ApprovalChoice")
            .field("id", &self.id)
            .finish()
    }
}

impl ApprovalChoice {
    pub fn standard() -> Vec<Self> {
        default_approval_choices()
    }
}

fn default_approval_choices() -> Vec<ApprovalChoice> {
    ["accept", "acceptForSession", "decline", "cancel"]
        .into_iter()
        .map(|id| ApprovalChoice {
            id: id.to_string(),
            result: Value::String(id.to_string()),
            persistence_match: None,
        })
        .collect()
}

fn deserialize_approval_choices<'de, D>(deserializer: D) -> Result<Vec<ApprovalChoice>, D::Error>
where
    D: Deserializer<'de>,
{
    let values = Vec::<Value>::deserialize(deserializer)?;
    values
        .into_iter()
        .map(|value| {
            let (id, persistence_match) = if let Some(id) = value.as_str() {
                if !matches!(id, "accept" | "acceptForSession" | "decline" | "cancel") {
                    return Err(serde::de::Error::custom("unsupported approval decision"));
                }
                (id.to_string(), None)
            } else {
                let object = value
                    .as_object()
                    .ok_or_else(|| serde::de::Error::custom("invalid approval decision"))?;
                if object.len() != 1 {
                    return Err(serde::de::Error::custom("invalid approval decision"));
                }
                let id = object.keys().next().expect("one decision key").as_str();
                if !matches!(
                    id,
                    "acceptWithExecpolicyAmendment" | "applyNetworkPolicyAmendment"
                ) {
                    return Err(serde::de::Error::custom("unsupported approval decision"));
                }
                let persistence_match =
                    validate_advanced_approval_choice(id, object.get(id).expect("key exists"))
                        .map_err(serde::de::Error::custom)?;
                (id.to_string(), Some(persistence_match))
            };
            Ok(ApprovalChoice {
                id,
                result: value,
                persistence_match,
            })
        })
        .collect()
}

fn validate_advanced_approval_choice(
    id: &str,
    payload: &Value,
) -> Result<ApprovalPersistenceMatch, &'static str> {
    let payload = payload
        .as_object()
        .ok_or("approval amendment payload must be an object")?;
    match id {
        "acceptWithExecpolicyAmendment" => {
            if payload.len() != 1 {
                return Err("execpolicy amendment payload has unknown fields");
            }
            let amendment = payload
                .get("execpolicy_amendment")
                .and_then(Value::as_array)
                .ok_or("execpolicy amendment must be a string array")?;
            let pattern = amendment
                .iter()
                .map(|value| {
                    value
                        .as_str()
                        .map(str::to_owned)
                        .ok_or("execpolicy amendment must be a string array")
                })
                .collect::<Result<Vec<_>, _>>()?;
            Ok(ApprovalPersistenceMatch::ExecPolicy { pattern })
        }
        "applyNetworkPolicyAmendment" => {
            if payload.len() != 1 {
                return Err("network policy amendment payload has unknown fields");
            }
            let amendment = payload
                .get("network_policy_amendment")
                .and_then(Value::as_object)
                .ok_or("network policy amendment must be an object")?;
            if amendment.len() != 2 || !amendment.get("host").is_some_and(Value::is_string) {
                return Err("network policy amendment has invalid fields");
            }
            let host = amendment
                .get("host")
                .and_then(Value::as_str)
                .expect("host was validated")
                .to_owned();
            let action = match amendment.get("action").and_then(Value::as_str) {
                Some("allow") => NetworkPolicyAction::Allow,
                Some("deny") => NetworkPolicyAction::Deny,
                _ => return Err("network policy action must be allow or deny"),
            };
            Ok(ApprovalPersistenceMatch::NetworkPolicy { host, action })
        }
        _ => Err("unsupported approval decision"),
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileApprovalRequest {
    pub thread_id: String,
    pub turn_id: String,
    pub item_id: String,
    pub reason: Option<String>,
    pub grant_root: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UserInputRequest {
    pub thread_id: String,
    pub turn_id: String,
    pub item_id: String,
    pub questions: Vec<UserInputQuestion>,
    pub auto_resolution_ms: Option<u64>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UserInputQuestion {
    pub id: String,
    pub header: String,
    pub question: String,
    #[serde(default)]
    pub is_other: bool,
    #[serde(default)]
    pub is_secret: bool,
    pub options: Option<Vec<UserInputOption>>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
pub struct UserInputOption {
    pub label: String,
    pub description: String,
}

#[derive(Clone, Eq, PartialEq)]
pub struct PermissionApprovalRequest {
    pub thread_id: String,
    pub turn_id: String,
    pub item_id: String,
    pub cwd: String,
    pub reason: Option<String>,
    pub requested_network: Option<bool>,
    pub read_paths: Vec<String>,
    pub write_paths: Vec<String>,
    pub requested_permissions: Value,
}

impl fmt::Debug for PermissionApprovalRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("PermissionApprovalRequest")
            .field("thread_id", &self.thread_id)
            .field("turn_id", &self.turn_id)
            .field("item_id", &self.item_id)
            .field("cwd", &self.cwd)
            .field("reason", &self.reason)
            .field("requested_network", &self.requested_network)
            .field("read_path_count", &self.read_paths.len())
            .field("write_path_count", &self.write_paths.len())
            .finish()
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ElicitationMode {
    Form,
    OpenAiForm,
    Url,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ElicitationFieldKind {
    Text,
    Number,
    Integer,
    Boolean,
    Select,
    MultiSelect,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ElicitationStringFormat {
    Email,
    Uri,
    Date,
    DateTime,
}

impl ElicitationStringFormat {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Email => "email",
            Self::Uri => "uri",
            Self::Date => "date",
            Self::DateTime => "date-time",
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ElicitationOption {
    pub value: String,
    pub label: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ElicitationField {
    pub id: String,
    pub title: String,
    pub description: Option<String>,
    pub required: bool,
    pub kind: ElicitationFieldKind,
    pub options: Vec<ElicitationOption>,
    pub min_length: Option<u32>,
    pub max_length: Option<u32>,
    pub format: Option<ElicitationStringFormat>,
    pub minimum: Option<Value>,
    pub maximum: Option<Value>,
    pub min_items: Option<u64>,
    pub max_items: Option<u64>,
    pub default_value: Option<Value>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct McpElicitationRequest {
    pub thread_id: String,
    pub turn_id: Option<String>,
    pub server_name: String,
    pub mode: ElicitationMode,
    pub message: String,
    pub fields: Vec<ElicitationField>,
    pub url: Option<String>,
    pub renderable: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PermissionApprovalWire {
    thread_id: String,
    turn_id: String,
    item_id: String,
    cwd: String,
    reason: Option<String>,
    permissions: Value,
}

fn permission_request(params: Value) -> Result<PermissionApprovalRequest, ProtocolDecodeError> {
    let wire: PermissionApprovalWire = decode(params)?;
    let summary = permission_summary(&wire.permissions);
    Ok(PermissionApprovalRequest {
        thread_id: wire.thread_id,
        turn_id: wire.turn_id,
        item_id: wire.item_id,
        cwd: wire.cwd,
        reason: wire.reason,
        requested_network: summary.requested_network,
        read_paths: summary.read_paths,
        write_paths: summary.write_paths,
        requested_permissions: wire.permissions,
    })
}

fn permission_summary(permissions: &Value) -> PermissionSummary {
    let network = permissions
        .get("network")
        .and_then(|value| value.get("enabled"))
        .and_then(Value::as_bool);
    let filesystem = permissions.get("fileSystem");
    let paths = |name: &str| {
        filesystem
            .and_then(|value| value.get(name))
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect::<Vec<_>>()
    };
    let mut read_paths = paths("read");
    let mut write_paths = paths("write");
    for entry in filesystem
        .and_then(|value| value.get("entries"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let Some(object) = entry.as_object() else {
            continue;
        };
        let Some(path) = object.get("path").and_then(permission_entry_path) else {
            continue;
        };
        match object.get("access").and_then(Value::as_str) {
            Some("read") => read_paths.push(path),
            Some("write") => write_paths.push(path),
            _ => {}
        }
    }
    read_paths.sort();
    read_paths.dedup();
    write_paths.sort();
    write_paths.dedup();
    PermissionSummary {
        requested_network: network,
        read_paths,
        write_paths,
    }
}

fn permission_entry_path(value: &Value) -> Option<String> {
    let object = value.as_object()?;
    match object.get("type")?.as_str()? {
        "path" => object.get("path")?.as_str().map(str::to_owned),
        "glob_pattern" => object
            .get("pattern")?
            .as_str()
            .map(|pattern| format!("glob:{pattern}")),
        "special" => object
            .get("value")?
            .get("kind")?
            .as_str()
            .map(|kind| format!("special:{kind}")),
        _ => None,
    }
}

fn elicitation_request(params: Value) -> Result<McpElicitationRequest, ProtocolDecodeError> {
    let object = params.as_object().ok_or(ProtocolDecodeError)?;
    let string = |name: &str| {
        object
            .get(name)
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or(ProtocolDecodeError)
    };
    let mode = match string("mode")?.as_str() {
        "form" => ElicitationMode::Form,
        "openai/form" => ElicitationMode::OpenAiForm,
        "url" => ElicitationMode::Url,
        _ => return Err(ProtocolDecodeError),
    };
    let url = object.get("url").and_then(Value::as_str).map(str::to_owned);
    let (fields, renderable) = match mode {
        ElicitationMode::Form => (
            parse_elicitation_fields(object.get("requestedSchema").ok_or(ProtocolDecodeError)?)?,
            true,
        ),
        ElicitationMode::OpenAiForm => match parse_elicitation_fields(
            object.get("requestedSchema").ok_or(ProtocolDecodeError)?,
        ) {
            Ok(fields) => (fields, true),
            Err(_) => (Vec::new(), false),
        },
        ElicitationMode::Url => (
            Vec::new(),
            url.as_deref()
                .is_some_and(|url| url.starts_with("https://") || url.starts_with("http://")),
        ),
    };
    Ok(McpElicitationRequest {
        thread_id: string("threadId")?,
        turn_id: object
            .get("turnId")
            .and_then(Value::as_str)
            .map(str::to_owned),
        server_name: string("serverName")?,
        mode,
        message: string("message")?,
        fields,
        url,
        renderable,
    })
}

fn parse_elicitation_fields(schema: &Value) -> Result<Vec<ElicitationField>, ProtocolDecodeError> {
    let object = schema.as_object().ok_or(ProtocolDecodeError)?;
    if object.get("type").and_then(Value::as_str) != Some("object") {
        return Err(ProtocolDecodeError);
    }
    let required = object
        .get("required")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect::<BTreeSet<_>>();
    let properties = object
        .get("properties")
        .and_then(Value::as_object)
        .ok_or(ProtocolDecodeError)?;
    properties
        .iter()
        .map(|(id, schema)| parse_elicitation_field(id, schema, required.contains(id.as_str())))
        .collect()
}

fn parse_elicitation_field(
    id: &str,
    schema: &Value,
    required: bool,
) -> Result<ElicitationField, ProtocolDecodeError> {
    let object = schema.as_object().ok_or(ProtocolDecodeError)?;
    let title = object
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or(id)
        .to_owned();
    let description = object
        .get("description")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let (kind, options) = if let Some(values) = object.get("enum").and_then(Value::as_array) {
        let names = match object.get("enumNames") {
            Some(value) => Some(value.as_array().ok_or(ProtocolDecodeError)?),
            None => None,
        };
        (
            ElicitationFieldKind::Select,
            values
                .iter()
                .enumerate()
                .map(|(index, value)| {
                    let value = value.as_str().ok_or(ProtocolDecodeError)?;
                    let label = names
                        .and_then(|names| names.get(index))
                        .map(|name| name.as_str().ok_or(ProtocolDecodeError))
                        .transpose()?
                        .unwrap_or(value);
                    Ok(ElicitationOption {
                        value: value.to_owned(),
                        label: label.to_owned(),
                    })
                })
                .collect::<Result<Vec<_>, ProtocolDecodeError>>()?,
        )
    } else if let Some(values) = object.get("oneOf").and_then(Value::as_array) {
        (ElicitationFieldKind::Select, parse_titled_options(values)?)
    } else {
        match object.get("type").and_then(Value::as_str) {
            Some("string") => (ElicitationFieldKind::Text, Vec::new()),
            Some("number") => (ElicitationFieldKind::Number, Vec::new()),
            Some("integer") => (ElicitationFieldKind::Integer, Vec::new()),
            Some("boolean") => (ElicitationFieldKind::Boolean, Vec::new()),
            Some("array") => {
                let items = object
                    .get("items")
                    .and_then(Value::as_object)
                    .ok_or(ProtocolDecodeError)?;
                let values = if let Some(values) = items.get("enum").and_then(Value::as_array) {
                    values
                        .iter()
                        .filter_map(Value::as_str)
                        .map(|value| ElicitationOption {
                            value: value.to_owned(),
                            label: value.to_owned(),
                        })
                        .collect()
                } else {
                    parse_titled_options(
                        items
                            .get("anyOf")
                            .or_else(|| items.get("oneOf"))
                            .and_then(Value::as_array)
                            .ok_or(ProtocolDecodeError)?,
                    )?
                };
                (ElicitationFieldKind::MultiSelect, values)
            }
            _ => return Err(ProtocolDecodeError),
        }
    };
    let (min_length, max_length, format, minimum, maximum, min_items, max_items, default_value) =
        match kind {
            ElicitationFieldKind::Text => (
                optional_u32(object, "minLength")?,
                optional_u32(object, "maxLength")?,
                optional_string_format(object)?,
                None,
                None,
                None,
                None,
                optional_default(object, Value::is_string)?,
            ),
            ElicitationFieldKind::Number | ElicitationFieldKind::Integer => (
                None,
                None,
                None,
                optional_number(object, "minimum")?,
                optional_number(object, "maximum")?,
                None,
                None,
                optional_default(object, Value::is_number)?,
            ),
            ElicitationFieldKind::Boolean => (
                None,
                None,
                None,
                None,
                None,
                None,
                None,
                optional_default(object, Value::is_boolean)?,
            ),
            ElicitationFieldKind::Select => (
                None,
                None,
                None,
                None,
                None,
                None,
                None,
                optional_default(object, Value::is_string)?,
            ),
            ElicitationFieldKind::MultiSelect => (
                None,
                None,
                None,
                None,
                None,
                optional_u64(object, "minItems")?,
                optional_u64(object, "maxItems")?,
                optional_default(object, |value| {
                    value
                        .as_array()
                        .is_some_and(|items| items.iter().all(Value::is_string))
                })?,
            ),
        };
    Ok(ElicitationField {
        id: id.to_owned(),
        title,
        description,
        required,
        kind,
        options,
        min_length,
        max_length,
        format,
        minimum,
        maximum,
        min_items,
        max_items,
        default_value,
    })
}

fn optional_u32(
    object: &serde_json::Map<String, Value>,
    name: &str,
) -> Result<Option<u32>, ProtocolDecodeError> {
    optional_u64(object, name)?
        .map(|value| u32::try_from(value).map_err(|_| ProtocolDecodeError))
        .transpose()
}

fn optional_u64(
    object: &serde_json::Map<String, Value>,
    name: &str,
) -> Result<Option<u64>, ProtocolDecodeError> {
    object
        .get(name)
        .map(|value| value.as_u64().ok_or(ProtocolDecodeError))
        .transpose()
}

fn optional_number(
    object: &serde_json::Map<String, Value>,
    name: &str,
) -> Result<Option<Value>, ProtocolDecodeError> {
    object
        .get(name)
        .map(|value| {
            value
                .is_number()
                .then(|| value.clone())
                .ok_or(ProtocolDecodeError)
        })
        .transpose()
}

fn optional_default(
    object: &serde_json::Map<String, Value>,
    valid: impl Fn(&Value) -> bool,
) -> Result<Option<Value>, ProtocolDecodeError> {
    object
        .get("default")
        .map(|value| {
            valid(value)
                .then(|| value.clone())
                .ok_or(ProtocolDecodeError)
        })
        .transpose()
}

fn optional_string_format(
    object: &serde_json::Map<String, Value>,
) -> Result<Option<ElicitationStringFormat>, ProtocolDecodeError> {
    object
        .get("format")
        .map(|value| match value.as_str() {
            Some("email") => Ok(ElicitationStringFormat::Email),
            Some("uri") => Ok(ElicitationStringFormat::Uri),
            Some("date") => Ok(ElicitationStringFormat::Date),
            Some("date-time") => Ok(ElicitationStringFormat::DateTime),
            _ => Err(ProtocolDecodeError),
        })
        .transpose()
}

fn parse_titled_options(values: &[Value]) -> Result<Vec<ElicitationOption>, ProtocolDecodeError> {
    values
        .iter()
        .map(|value| {
            let object = value.as_object().ok_or(ProtocolDecodeError)?;
            Ok(ElicitationOption {
                value: object
                    .get("const")
                    .and_then(Value::as_str)
                    .ok_or(ProtocolDecodeError)?
                    .to_owned(),
                label: object
                    .get("title")
                    .and_then(Value::as_str)
                    .ok_or(ProtocolDecodeError)?
                    .to_owned(),
            })
        })
        .collect()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LegacyCommandWire {
    conversation_id: String,
    call_id: String,
    command: Vec<String>,
    cwd: String,
    reason: Option<String>,
}

fn legacy_command_request(params: Value) -> Result<CommandApprovalRequest, ProtocolDecodeError> {
    let wire: LegacyCommandWire = decode(params)?;
    Ok(CommandApprovalRequest {
        thread_id: wire.conversation_id,
        turn_id: String::new(),
        item_id: wire.call_id,
        command: Some(wire.command.join(" ")),
        cwd: Some(wire.cwd),
        reason: wire.reason,
        approval_choices: default_approval_choices(),
        additional_permissions: PermissionSummary::default(),
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LegacyFileWire {
    conversation_id: String,
    call_id: String,
    reason: Option<String>,
    grant_root: Option<String>,
}

fn legacy_file_request(params: Value) -> Result<FileApprovalRequest, ProtocolDecodeError> {
    let wire: LegacyFileWire = decode(params)?;
    Ok(FileApprovalRequest {
        thread_id: wire.conversation_id,
        turn_id: String::new(),
        item_id: wire.call_id,
        reason: wire.reason,
        grant_root: wire.grant_root,
    })
}

fn decode<T>(value: Value) -> Result<T, ProtocolDecodeError>
where
    T: for<'de> Deserialize<'de>,
{
    serde_json::from_value(value).map_err(|_| ProtocolDecodeError)
}

#[derive(Clone, Copy, Debug, Eq, Error, PartialEq)]
#[error("app-server conversation payload did not match the pinned protocol slice")]
pub struct ProtocolDecodeError;
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TemplateCompileParams {
    pub account_id: String,
    pub version: String,
    pub source: String,
    pub output: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TemplateCompileResponse {
    pub compiled: bool,
}

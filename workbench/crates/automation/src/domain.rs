use chrono::{DateTime, Utc};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use thiserror::Error;

pub const MAX_PROMPT_BYTES: usize = 65_536;
const MAX_NAME_BYTES: usize = 128;
const MAX_WORKSPACE_BYTES: usize = 32_768;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AutomationId(pub(crate) String);

impl AutomationId {
    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn parse(value: String) -> Result<Self, &'static str> {
        exact_generated_id(&value, "automation_")
            .then_some(Self(value))
            .ok_or("invalid automation id")
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RunId(pub(crate) String);

impl RunId {
    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn parse(value: String) -> Result<Self, &'static str> {
        exact_generated_id(&value, "run_")
            .then_some(Self(value))
            .ok_or("invalid automation run id")
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ExecutionIntentId(pub(crate) String);

impl ExecutionIntentId {
    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub(crate) fn parse(value: String) -> Result<Self, &'static str> {
        exact_generated_id(&value, "intent_")
            .then_some(Self(value))
            .ok_or("invalid execution intent id")
    }
}

macro_rules! impl_exact_id_serde {
    ($type:ty, $error:literal) => {
        impl Serialize for $type {
            fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
            where
                S: Serializer,
            {
                serializer.serialize_str(self.as_str())
            }
        }

        impl<'de> Deserialize<'de> for $type {
            fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
            where
                D: Deserializer<'de>,
            {
                let value = String::deserialize(deserializer)?;
                Self::parse(value).map_err(|_| serde::de::Error::custom($error))
            }
        }
    };
}

impl_exact_id_serde!(AutomationId, "invalid automation id");
impl_exact_id_serde!(RunId, "invalid automation run id");
impl_exact_id_serde!(ExecutionIntentId, "invalid execution intent id");

fn exact_generated_id(value: &str, prefix: &str) -> bool {
    value.len() == prefix.len() + 32
        && value.starts_with(prefix)
        && value[prefix.len()..]
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProviderModelRef {
    pub provider_id: String,
    pub model_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum AutomationSchedule {
    Once {
        at: DateTime<Utc>,
    },
    Cron {
        expression: String,
        timezone: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum OverlapPolicy {
    Skip,
    Queue,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum FailurePolicy {
    Stop,
    Retry {
        #[serde(rename = "maxAttempts")]
        max_attempts: u8,
        #[serde(rename = "backoffSeconds")]
        backoff_seconds: u32,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AutomationDraft {
    pub name: String,
    pub workspace: String,
    pub prompt: String,
    pub model: ProviderModelRef,
    pub permission_profile_id: String,
    pub private_skills: Vec<String>,
    pub timeout_seconds: u32,
    pub overlap_policy: OverlapPolicy,
    pub max_concurrency: u8,
    pub failure_policy: FailurePolicy,
    pub schedule: AutomationSchedule,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedAutomationDraft(pub(crate) AutomationDraft);

impl ValidatedAutomationDraft {
    pub fn as_draft(&self) -> &AutomationDraft {
        &self.0
    }

    pub fn into_draft(self) -> AutomationDraft {
        self.0
    }
}

impl AutomationDraft {
    pub fn validate(self) -> Result<ValidatedAutomationDraft, ValidationError> {
        validate_text(&self.name, MAX_NAME_BYTES, "invalid_name")?;
        if self.workspace.is_empty()
            || self.workspace.len() > MAX_WORKSPACE_BYTES
            || self.workspace.contains('\0')
        {
            return Err(ValidationError::new("invalid_workspace"));
        }
        if self.prompt.is_empty() {
            return Err(ValidationError::new("prompt_required"));
        }
        if self.prompt.len() > MAX_PROMPT_BYTES {
            return Err(ValidationError::new("prompt_too_large"));
        }
        if !valid_model_identifier(&self.model.provider_id) {
            return Err(ValidationError::new("invalid_provider_id"));
        }
        if !valid_model_identifier(&self.model.model_id) {
            return Err(ValidationError::new("invalid_model_id"));
        }
        if !canonical_builtin_permission_profile(&self.permission_profile_id)
            && !valid_identifier(&self.permission_profile_id)
        {
            return Err(ValidationError::new("invalid_permission_profile_id"));
        }
        validate_identifiers(&self.private_skills, "invalid_private_skill_id")?;
        if !(1..=86_400).contains(&self.timeout_seconds) {
            return Err(ValidationError::new("invalid_timeout"));
        }
        if !(1..=8).contains(&self.max_concurrency)
            || (self.overlap_policy == OverlapPolicy::Skip && self.max_concurrency != 1)
        {
            return Err(ValidationError::new("invalid_concurrency_policy"));
        }
        if let FailurePolicy::Retry {
            max_attempts,
            backoff_seconds,
        } = self.failure_policy
            && (!(1..=10).contains(&max_attempts) || !(1..=86_400).contains(&backoff_seconds))
        {
            return Err(ValidationError::new("invalid_failure_policy"));
        }
        crate::ValidatedSchedule::new(self.schedule.clone())?;
        Ok(ValidatedAutomationDraft(self))
    }
}

fn validate_text(value: &str, max_bytes: usize, code: &'static str) -> Result<(), ValidationError> {
    if value.trim().is_empty() || value.len() > max_bytes || value.contains('\0') {
        return Err(ValidationError::new(code));
    }
    Ok(())
}

fn validate_identifiers(values: &[String], code: &'static str) -> Result<(), ValidationError> {
    if values.len() > 128 || values.iter().any(|value| !valid_identifier(value)) {
        return Err(ValidationError::new(code));
    }
    let mut ordered = values.to_vec();
    ordered.sort();
    if ordered.windows(2).any(|pair| pair[0] == pair[1]) {
        return Err(ValidationError::new(code));
    }
    Ok(())
}

fn valid_identifier(value: &str) -> bool {
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    value.len() <= 128
        && first.is_ascii_alphanumeric()
        && chars.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.'))
}

fn canonical_builtin_permission_profile(value: &str) -> bool {
    matches!(value, ":read-only" | ":workspace" | ":danger-full-access")
}

fn valid_model_identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 160
        && value
            .chars()
            .all(|ch| ch.is_ascii_graphic() && !matches!(ch, '\\' | '"' | '\''))
}

#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[error("{code}")]
pub struct ValidationError {
    code: &'static str,
}

impl ValidationError {
    pub(crate) const fn new(code: &'static str) -> Self {
        Self { code }
    }

    pub const fn code(&self) -> &'static str {
        self.code
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AutomationDefinition {
    pub id: AutomationId,
    /// Product Account owner. Definitions returned by the account-scoped API
    /// are always owned; legacy unowned rows are intentionally not exposed.
    pub account_id: String,
    pub revision: u64,
    pub paused: bool,
    pub next_run_at_ms: Option<i64>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub deleted_at_ms: Option<i64>,
    #[serde(flatten)]
    pub draft: AutomationDraft,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RunState {
    Queued,
    Claimed,
    Running,
    ReconcileRequired,
    Completed,
    Failed,
    Interrupted,
    AttentionRequired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ExecutionPhase {
    Ready,
    ThreadStartRequested,
    ThreadCreated,
    TurnStartRequested,
    Running,
}

impl ExecutionPhase {
    pub(crate) fn parse(value: &str) -> Option<Self> {
        Some(match value {
            "ready" => Self::Ready,
            "thread_start_requested" => Self::ThreadStartRequested,
            "thread_created" => Self::ThreadCreated,
            "turn_start_requested" => Self::TurnStartRequested,
            "running" => Self::Running,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunTerminalState {
    Completed,
    Failed,
    Interrupted,
    AttentionRequired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RunTerminationIntent {
    Timeout,
    Cancel,
    Attention,
}

impl RunTerminalState {
    pub(crate) const fn as_state(self) -> RunState {
        match self {
            Self::Completed => RunState::Completed,
            Self::Failed => RunState::Failed,
            Self::Interrupted => RunState::Interrupted,
            Self::AttentionRequired => RunState::AttentionRequired,
        }
    }
}

impl RunState {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Claimed => "claimed",
            Self::Running => "running",
            Self::ReconcileRequired => "reconcile_required",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Interrupted => "interrupted",
            Self::AttentionRequired => "attention_required",
        }
    }

    pub(crate) fn parse(value: &str) -> Option<Self> {
        Some(match value {
            "queued" => Self::Queued,
            "claimed" => Self::Claimed,
            "running" => Self::Running,
            "reconcile_required" => Self::ReconcileRequired,
            "completed" => Self::Completed,
            "failed" => Self::Failed,
            "interrupted" => Self::Interrupted,
            "attention_required" => Self::AttentionRequired,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StoredFailureSnapshot {
    pub version: u8,
    pub code: String,
    pub occurred_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AutomationRun {
    pub id: RunId,
    pub automation_id: AutomationId,
    /// Redundant Product Account owner, constrained to match the definition.
    pub account_id: String,
    pub execution_intent_id: ExecutionIntentId,
    pub definition_revision: u64,
    pub execution_draft: AutomationDraft,
    pub attempt: u32,
    pub state: RunState,
    pub execution_phase: ExecutionPhase,
    pub scheduled_for_ms: i64,
    pub lease_owner: Option<String>,
    pub lease_fence: Option<String>,
    pub lease_expires_at_ms: Option<i64>,
    pub thread_id: Option<String>,
    pub turn_id: Option<String>,
    pub error_code: Option<String>,
    pub failure: Option<StoredFailureSnapshot>,
    pub termination_intent: Option<RunTerminationIntent>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub completed_at_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunLeaseGuard {
    pub lease_owner: String,
    pub attempt: u32,
    pub lease_fence: String,
}

impl AutomationRun {
    pub fn lease_guard(&self) -> Option<RunLeaseGuard> {
        Some(RunLeaseGuard {
            lease_owner: self.lease_owner.clone()?,
            attempt: self.attempt,
            lease_fence: self.lease_fence.clone()?,
        })
    }
}

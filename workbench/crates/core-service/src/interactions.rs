use std::collections::{BTreeMap, VecDeque};
use std::fmt;
use std::time::Duration;
use std::time::Instant;
use std::time::SystemTime;
use std::time::UNIX_EPOCH;

use catalyst_codex_runtime_client::RpcId;
use catalyst_protocol::ApprovalChoice;
use catalyst_protocol::ApprovalPersistenceMatch;
use catalyst_protocol::ElicitationField;
use catalyst_protocol::ElicitationFieldKind;
use catalyst_protocol::ElicitationMode;
use catalyst_protocol::ElicitationStringFormat;
use catalyst_protocol::InteractionRequest;
use catalyst_protocol::NetworkPolicyAction;
use catalyst_protocol::UserInputQuestion;
use serde::Serialize;
use serde_json::Value;
use serde_json::json;
use thiserror::Error;

const DEFAULT_TIMEOUT: Duration = Duration::from_secs(300);
// Tombstones absorb a `serverRequest/resolved` that races ahead of its `register`. That race settles
// in milliseconds, so bound the deque by TIME (TTL) rather than a fixed count — a fixed cap could
// evict a still-relevant tombstone under a burst and let the late `register` resurrect a ghost pending
// interaction. The hard cap is only an OOM backstop, far above the TTL-bounded working set.
const RESOLVED_TOMBSTONE_TTL: Duration = Duration::from_secs(30);
const RESOLVED_TOMBSTONE_HARD_CAP: usize = 4096;

#[derive(Clone, Debug, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(transparent)]
pub struct InteractionId(String);

impl InteractionId {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum InteractionKind {
    CommandApproval,
    FileApproval,
    UserInput,
    PermissionApproval,
    McpElicitation,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingInteractionView {
    pub id: InteractionId,
    pub expires_at_ms: u64,
    pub kind: InteractionKind,
    pub thread_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub item_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grant_root: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub questions: Vec<UserInputQuestionView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requested_network: Option<bool>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub read_paths: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub write_paths: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub elicitation_mode: Option<ElicitationModeView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub elicitation_fields: Vec<ElicitationFieldView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub approval_choices: Vec<ApprovalChoiceView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub elicitation_renderable: Option<bool>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalChoiceView {
    pub id: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub persistence_scope: Option<ApprovalPersistenceScopeView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub persistence_match: Option<ApprovalPersistenceMatchView>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ApprovalPersistenceScopeView {
    ExecPolicy,
    NetworkPolicy,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ApprovalPersistenceMatchView {
    ExecPolicy {
        pattern: Vec<String>,
    },
    NetworkPolicy {
        host: String,
        action: NetworkPolicyActionView,
    },
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum NetworkPolicyActionView {
    Allow,
    Deny,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ElicitationModeView {
    Form,
    OpenAiForm,
    Url,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ElicitationFieldKindView {
    Text,
    Number,
    Integer,
    Boolean,
    Select,
    MultiSelect,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ElicitationStringFormatView {
    Email,
    Uri,
    Date,
    DateTime,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ElicitationFieldView {
    pub id: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub required: bool,
    pub kind: ElicitationFieldKindView,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<ElicitationOptionView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_length: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_length: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub format: Option<ElicitationStringFormatView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub minimum: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub maximum: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_items: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_items: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_value: Option<Value>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct ElicitationOptionView {
    pub value: String,
    pub label: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UserInputQuestionView {
    pub id: String,
    pub header: String,
    pub question: String,
    pub is_other: bool,
    pub is_secret: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<UserInputOptionView>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct UserInputOptionView {
    pub label: String,
    pub description: String,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ApprovalDecision {
    Accept,
    AcceptForSession,
    AcceptWithExecpolicyAmendment,
    ApplyNetworkPolicyAmendment,
    Decline,
    Cancel,
}

impl ApprovalDecision {
    fn wire_name(self) -> &'static str {
        match self {
            Self::Accept => "accept",
            Self::AcceptForSession => "acceptForSession",
            Self::AcceptWithExecpolicyAmendment => "acceptWithExecpolicyAmendment",
            Self::ApplyNetworkPolicyAmendment => "applyNetworkPolicyAmendment",
            Self::Decline => "decline",
            Self::Cancel => "cancel",
        }
    }
}

pub struct UserInputAnswers {
    answers: BTreeMap<String, Vec<String>>,
}

impl UserInputAnswers {
    pub fn new(answers: BTreeMap<String, Vec<String>>) -> Self {
        Self { answers }
    }

    fn into_result(self) -> Value {
        let answers = self
            .answers
            .into_iter()
            .map(|(id, answers)| (id, json!({ "answers": answers })))
            .collect::<serde_json::Map<String, Value>>();
        json!({ "answers": answers })
    }
}

impl fmt::Debug for UserInputAnswers {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("UserInputAnswers")
            .field("question_count", &self.answers.len())
            .finish()
    }
}

#[derive(Debug)]
pub enum InteractionResponse {
    Approval(ApprovalDecision),
    UserInput(UserInputAnswers),
    Permission(PermissionDecision),
    Elicitation(ElicitationDecision),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PermissionGrantScope {
    Turn,
    Session,
}

impl PermissionGrantScope {
    fn wire_name(self) -> &'static str {
        match self {
            Self::Turn => "turn",
            Self::Session => "session",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PermissionDecision {
    Grant { scope: PermissionGrantScope },
    Decline,
    Cancel,
}

pub struct ElicitationAnswers {
    content: BTreeMap<String, Value>,
}

impl ElicitationAnswers {
    pub fn new(content: BTreeMap<String, Value>) -> Self {
        Self { content }
    }
}

impl fmt::Debug for ElicitationAnswers {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ElicitationAnswers")
            .field("field_count", &self.content.len())
            .finish()
    }
}

#[derive(Debug)]
pub enum ElicitationDecision {
    Accept(ElicitationAnswers),
    Decline,
    Cancel,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CompletedInteraction {
    pub rpc_id: RpcId,
    pub result: Value,
}

struct PendingEntry {
    rpc_id: RpcId,
    deadline: Instant,
    response_context: ResponseContext,
    view: PendingInteractionView,
}

#[derive(Clone)]
enum ResponseContext {
    Approval {
        legacy: bool,
        choices: BTreeMap<String, Value>,
    },
    UserInput {
        questions: Vec<UserInputQuestion>,
    },
    Permission {
        requested: Value,
    },
    Elicitation {
        fields: Vec<ElicitationField>,
        renderable: bool,
    },
}

pub struct InteractionRegistry {
    next_id: u64,
    timeout: Duration,
    entries: BTreeMap<InteractionId, PendingEntry>,
    resolved_before_request: VecDeque<(RpcId, Instant)>,
}

impl Default for InteractionRegistry {
    fn default() -> Self {
        Self::with_timeout(DEFAULT_TIMEOUT)
    }
}

impl InteractionRegistry {
    pub fn with_timeout(timeout: Duration) -> Self {
        Self {
            next_id: 1,
            timeout,
            entries: BTreeMap::new(),
            resolved_before_request: VecDeque::new(),
        }
    }

    pub fn register(
        &mut self,
        rpc_id: RpcId,
        request: InteractionRequest,
        now: Instant,
    ) -> Option<PendingInteractionView> {
        if let Some(index) = self
            .resolved_before_request
            .iter()
            .position(|(resolved, _)| resolved == &rpc_id)
        {
            self.resolved_before_request.remove(index);
            return None;
        }
        let id = InteractionId(format!("interaction-{}", self.next_id));
        self.next_id += 1;
        let (mut view, request_timeout, response_context) = view(id.clone(), request);
        let effective_timeout = request_timeout.unwrap_or(self.timeout).min(self.timeout);
        let deadline = now + effective_timeout;
        view.expires_at_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .saturating_add(effective_timeout)
            .as_millis()
            .try_into()
            .unwrap_or(u64::MAX);
        self.entries.insert(
            id,
            PendingEntry {
                rpc_id,
                deadline,
                response_context,
                view: view.clone(),
            },
        );
        Some(view)
    }

    pub fn pending(&self) -> Vec<PendingInteractionView> {
        self.entries
            .values()
            .map(|entry| entry.view.clone())
            .collect()
    }

    pub fn resolve_rpc(&mut self, rpc_id: &RpcId, now: Instant) -> bool {
        let id = self
            .entries
            .iter()
            .find_map(|(id, entry)| (&entry.rpc_id == rpc_id).then(|| id.clone()));
        if id.and_then(|id| self.entries.remove(&id)).is_some() {
            true
        } else {
            // Evict tombstones older than the TTL (front is oldest — push_back keeps them ordered), so
            // the deque is bounded by time rather than a fixed count that could drop a live race.
            while let Some((_, at)) = self.resolved_before_request.front() {
                if now.duration_since(*at) > RESOLVED_TOMBSTONE_TTL {
                    self.resolved_before_request.pop_front();
                } else {
                    break;
                }
            }
            if !self
                .resolved_before_request
                .iter()
                .any(|(resolved, _)| resolved == rpc_id)
            {
                if self.resolved_before_request.len() >= RESOLVED_TOMBSTONE_HARD_CAP {
                    self.resolved_before_request.pop_front();
                }
                self.resolved_before_request
                    .push_back((rpc_id.clone(), now));
            }
            false
        }
    }

    /// Validate and encode without removing the pending request. A failed transport write
    /// leaves the same request available for retry.
    pub fn prepare_response(
        &self,
        id: &InteractionId,
        response: InteractionResponse,
    ) -> Result<CompletedInteraction, InteractionError> {
        let entry = self.entries.get(id).ok_or(InteractionError::NotPending)?;
        if !response_matches(entry.view.kind, &response) {
            return Err(InteractionError::ResponseKindMismatch);
        }
        validate_response(&entry.response_context, &response)?;
        Ok(CompletedInteraction {
            rpc_id: entry.rpc_id.clone(),
            result: response_result(entry.response_context.clone(), response),
        })
    }

    pub fn complete(
        &mut self,
        id: &InteractionId,
        response: InteractionResponse,
    ) -> Result<CompletedInteraction, InteractionError> {
        let completed = self.prepare_response(id, response)?;
        self.entries.remove(id);
        Ok(completed)
    }

    pub fn expire(&mut self, now: Instant) -> Vec<CompletedInteraction> {
        let expired = self
            .entries
            .iter()
            .filter(|(_, entry)| entry.deadline <= now)
            .map(|(id, _)| id.clone())
            .collect::<Vec<_>>();
        expired
            .into_iter()
            .filter_map(|id| self.remove_rejected(&id))
            .collect()
    }

    pub fn drain_rejections(&mut self) -> Vec<CompletedInteraction> {
        let ids = self.entries.keys().cloned().collect::<Vec<_>>();
        ids.into_iter()
            .filter_map(|id| self.remove_rejected(&id))
            .collect()
    }

    pub fn reject_for_turn(&mut self, thread_id: &str, turn_id: &str) -> Vec<CompletedInteraction> {
        let ids = self
            .entries
            .iter()
            .filter(|(_, entry)| {
                entry.view.thread_id == thread_id
                    && entry
                        .view
                        .turn_id
                        .as_deref()
                        .is_none_or(|candidate| candidate == turn_id)
            })
            .map(|(id, _)| id.clone())
            .collect::<Vec<_>>();
        ids.into_iter()
            .filter_map(|id| self.remove_rejected(&id))
            .collect()
    }

    fn remove_rejected(&mut self, id: &InteractionId) -> Option<CompletedInteraction> {
        let entry = self.entries.remove(id)?;
        Some(CompletedInteraction {
            rpc_id: entry.rpc_id,
            result: rejection_result(entry.response_context),
        })
    }
}

fn view(
    id: InteractionId,
    request: InteractionRequest,
) -> (PendingInteractionView, Option<Duration>, ResponseContext) {
    match request {
        InteractionRequest::CommandApproval(request) => {
            let approval_choices = request.approval_choices;
            let additional_permissions = request.additional_permissions;
            (
                PendingInteractionView {
                    id,
                    expires_at_ms: 0,
                    kind: InteractionKind::CommandApproval,
                    thread_id: request.thread_id,
                    turn_id: Some(request.turn_id),
                    item_id: Some(request.item_id),
                    command: request.command,
                    cwd: request.cwd,
                    reason: request.reason,
                    grant_root: None,
                    questions: Vec::new(),
                    requested_network: additional_permissions.requested_network,
                    read_paths: additional_permissions.read_paths,
                    write_paths: additional_permissions.write_paths,
                    server_name: None,
                    elicitation_mode: None,
                    message: None,
                    elicitation_fields: Vec::new(),
                    url: None,
                    approval_choices: approval_choice_views(&approval_choices),
                    elicitation_renderable: None,
                },
                None,
                ResponseContext::Approval {
                    legacy: false,
                    choices: approval_choice_results(approval_choices),
                },
            )
        }
        InteractionRequest::FileApproval(request) => (
            PendingInteractionView {
                id,
                expires_at_ms: 0,
                kind: InteractionKind::FileApproval,
                thread_id: request.thread_id,
                turn_id: Some(request.turn_id),
                item_id: Some(request.item_id),
                command: None,
                cwd: None,
                reason: request.reason,
                grant_root: request.grant_root,
                questions: Vec::new(),
                requested_network: None,
                read_paths: Vec::new(),
                write_paths: Vec::new(),
                server_name: None,
                elicitation_mode: None,
                message: None,
                elicitation_fields: Vec::new(),
                url: None,
                approval_choices: approval_choice_views(&ApprovalChoice::standard()),
                elicitation_renderable: None,
            },
            None,
            ResponseContext::Approval {
                legacy: false,
                choices: approval_choice_results(ApprovalChoice::standard()),
            },
        ),
        InteractionRequest::UserInput(request) => {
            let timeout = request.auto_resolution_ms.map(Duration::from_millis);
            let questions = request.questions;
            (
                PendingInteractionView {
                    id,
                    expires_at_ms: 0,
                    kind: InteractionKind::UserInput,
                    thread_id: request.thread_id,
                    turn_id: Some(request.turn_id),
                    item_id: Some(request.item_id),
                    command: None,
                    cwd: None,
                    reason: None,
                    grant_root: None,
                    questions: questions.iter().cloned().map(question_view).collect(),
                    requested_network: None,
                    read_paths: Vec::new(),
                    write_paths: Vec::new(),
                    server_name: None,
                    elicitation_mode: None,
                    message: None,
                    elicitation_fields: Vec::new(),
                    url: None,
                    approval_choices: Vec::new(),
                    elicitation_renderable: None,
                },
                timeout,
                ResponseContext::UserInput { questions },
            )
        }
        InteractionRequest::PermissionApproval(request) => {
            let response_context = ResponseContext::Permission {
                requested: request.requested_permissions,
            };
            (
                PendingInteractionView {
                    id,
                    expires_at_ms: 0,
                    kind: InteractionKind::PermissionApproval,
                    thread_id: request.thread_id,
                    turn_id: Some(request.turn_id),
                    item_id: Some(request.item_id),
                    command: None,
                    cwd: Some(request.cwd),
                    reason: request.reason,
                    grant_root: None,
                    questions: Vec::new(),
                    requested_network: request.requested_network,
                    read_paths: request.read_paths,
                    write_paths: request.write_paths,
                    server_name: None,
                    elicitation_mode: None,
                    message: None,
                    elicitation_fields: Vec::new(),
                    url: None,
                    approval_choices: Vec::new(),
                    elicitation_renderable: None,
                },
                None,
                response_context,
            )
        }
        InteractionRequest::McpElicitation(request) => {
            let response_context = ResponseContext::Elicitation {
                fields: request.fields.clone(),
                renderable: request.renderable,
            };
            (
                PendingInteractionView {
                    id,
                    expires_at_ms: 0,
                    kind: InteractionKind::McpElicitation,
                    thread_id: request.thread_id,
                    turn_id: request.turn_id,
                    item_id: None,
                    command: None,
                    cwd: None,
                    reason: None,
                    grant_root: None,
                    questions: Vec::new(),
                    requested_network: None,
                    read_paths: Vec::new(),
                    write_paths: Vec::new(),
                    server_name: Some(request.server_name),
                    elicitation_mode: Some(match request.mode {
                        ElicitationMode::Form => ElicitationModeView::Form,
                        ElicitationMode::OpenAiForm => ElicitationModeView::OpenAiForm,
                        ElicitationMode::Url => ElicitationModeView::Url,
                    }),
                    message: Some(request.message),
                    elicitation_fields: request
                        .fields
                        .into_iter()
                        .map(elicitation_field_view)
                        .collect(),
                    url: request.url,
                    approval_choices: Vec::new(),
                    elicitation_renderable: Some(request.renderable),
                },
                None,
                response_context,
            )
        }
        InteractionRequest::LegacyCommandApproval(request) => (
            PendingInteractionView {
                id,
                expires_at_ms: 0,
                kind: InteractionKind::CommandApproval,
                thread_id: request.thread_id,
                turn_id: None,
                item_id: Some(request.item_id),
                command: request.command,
                cwd: request.cwd,
                reason: request.reason,
                grant_root: None,
                questions: Vec::new(),
                requested_network: None,
                read_paths: Vec::new(),
                write_paths: Vec::new(),
                server_name: None,
                elicitation_mode: None,
                message: None,
                elicitation_fields: Vec::new(),
                url: None,
                approval_choices: approval_choice_views(&ApprovalChoice::standard()),
                elicitation_renderable: None,
            },
            None,
            ResponseContext::Approval {
                legacy: true,
                choices: approval_choice_results(ApprovalChoice::standard()),
            },
        ),
        InteractionRequest::LegacyFileApproval(request) => (
            PendingInteractionView {
                id,
                expires_at_ms: 0,
                kind: InteractionKind::FileApproval,
                thread_id: request.thread_id,
                turn_id: None,
                item_id: Some(request.item_id),
                command: None,
                cwd: None,
                reason: request.reason,
                grant_root: request.grant_root,
                questions: Vec::new(),
                requested_network: None,
                read_paths: Vec::new(),
                write_paths: Vec::new(),
                server_name: None,
                elicitation_mode: None,
                message: None,
                elicitation_fields: Vec::new(),
                url: None,
                approval_choices: approval_choice_views(&ApprovalChoice::standard()),
                elicitation_renderable: None,
            },
            None,
            ResponseContext::Approval {
                legacy: true,
                choices: approval_choice_results(ApprovalChoice::standard()),
            },
        ),
    }
}

fn approval_choice_views(choices: &[ApprovalChoice]) -> Vec<ApprovalChoiceView> {
    choices
        .iter()
        .map(|choice| ApprovalChoiceView {
            id: choice.id.clone(),
            label: match choice.id.as_str() {
                "accept" => "Allow once",
                "acceptForSession" => "Allow for session",
                "acceptWithExecpolicyAmendment" => "Allow this command pattern",
                "applyNetworkPolicyAmendment" => "Apply network policy",
                "decline" => "Decline",
                "cancel" => "Cancel turn",
                _ => "Unsupported decision",
            }
            .to_string(),
            persistence_scope: match choice.id.as_str() {
                "acceptWithExecpolicyAmendment" => Some(ApprovalPersistenceScopeView::ExecPolicy),
                "applyNetworkPolicyAmendment" => Some(ApprovalPersistenceScopeView::NetworkPolicy),
                _ => None,
            },
            persistence_match: choice
                .persistence_match
                .as_ref()
                .map(|effect| match effect {
                    ApprovalPersistenceMatch::ExecPolicy { pattern } => {
                        ApprovalPersistenceMatchView::ExecPolicy {
                            pattern: pattern.clone(),
                        }
                    }
                    ApprovalPersistenceMatch::NetworkPolicy { host, action } => {
                        ApprovalPersistenceMatchView::NetworkPolicy {
                            host: host.clone(),
                            action: match action {
                                NetworkPolicyAction::Allow => NetworkPolicyActionView::Allow,
                                NetworkPolicyAction::Deny => NetworkPolicyActionView::Deny,
                            },
                        }
                    }
                }),
        })
        .collect()
}

fn approval_choice_results(choices: Vec<ApprovalChoice>) -> BTreeMap<String, Value> {
    choices
        .into_iter()
        .map(|choice| (choice.id, choice.result))
        .collect()
}

fn elicitation_field_view(field: ElicitationField) -> ElicitationFieldView {
    ElicitationFieldView {
        id: field.id,
        title: field.title,
        description: field.description,
        required: field.required,
        kind: match field.kind {
            ElicitationFieldKind::Text => ElicitationFieldKindView::Text,
            ElicitationFieldKind::Number => ElicitationFieldKindView::Number,
            ElicitationFieldKind::Integer => ElicitationFieldKindView::Integer,
            ElicitationFieldKind::Boolean => ElicitationFieldKindView::Boolean,
            ElicitationFieldKind::Select => ElicitationFieldKindView::Select,
            ElicitationFieldKind::MultiSelect => ElicitationFieldKindView::MultiSelect,
        },
        options: field
            .options
            .into_iter()
            .map(|option| ElicitationOptionView {
                value: option.value,
                label: option.label,
            })
            .collect(),
        min_length: field.min_length,
        max_length: field.max_length,
        format: field.format.map(|format| match format {
            ElicitationStringFormat::Email => ElicitationStringFormatView::Email,
            ElicitationStringFormat::Uri => ElicitationStringFormatView::Uri,
            ElicitationStringFormat::Date => ElicitationStringFormatView::Date,
            ElicitationStringFormat::DateTime => ElicitationStringFormatView::DateTime,
        }),
        minimum: field.minimum,
        maximum: field.maximum,
        min_items: field.min_items,
        max_items: field.max_items,
        default_value: field.default_value,
    }
}

fn question_view(question: UserInputQuestion) -> UserInputQuestionView {
    UserInputQuestionView {
        id: question.id,
        header: question.header,
        question: question.question,
        is_other: question.is_other,
        is_secret: question.is_secret,
        options: question
            .options
            .unwrap_or_default()
            .into_iter()
            .map(|option| UserInputOptionView {
                label: option.label,
                description: option.description,
            })
            .collect(),
    }
}

fn response_matches(kind: InteractionKind, response: &InteractionResponse) -> bool {
    matches!(
        (kind, response),
        (
            InteractionKind::CommandApproval | InteractionKind::FileApproval,
            InteractionResponse::Approval(_)
        ) | (
            InteractionKind::UserInput,
            InteractionResponse::UserInput(_)
        ) | (
            InteractionKind::PermissionApproval,
            InteractionResponse::Permission(_)
        ) | (
            InteractionKind::McpElicitation,
            InteractionResponse::Elicitation(_)
        )
    )
}

fn validate_response(
    context: &ResponseContext,
    response: &InteractionResponse,
) -> Result<(), InteractionError> {
    match (context, response) {
        (ResponseContext::Approval { choices, .. }, InteractionResponse::Approval(decision)) => {
            choices
                .contains_key(decision.wire_name())
                .then_some(())
                .ok_or(InteractionError::InvalidResponse)
        }
        (
            ResponseContext::Elicitation { fields, renderable },
            InteractionResponse::Elicitation(ElicitationDecision::Accept(answers)),
        ) => {
            if !renderable {
                Err(InteractionError::InvalidResponse)
            } else {
                validate_elicitation(fields, &answers.content)
            }
        }
        (ResponseContext::UserInput { questions }, InteractionResponse::UserInput(answers)) => {
            validate_user_input(questions, &answers.answers)
        }
        _ => Ok(()),
    }
}

fn validate_user_input(
    questions: &[UserInputQuestion],
    answers: &BTreeMap<String, Vec<String>>,
) -> Result<(), InteractionError> {
    if answers.is_empty() {
        return Ok(());
    }
    if answers
        .keys()
        .any(|id| !questions.iter().any(|question| &question.id == id))
    {
        return Err(InteractionError::InvalidResponse);
    }
    for question in questions {
        let Some(values) = answers.get(&question.id) else {
            return Err(InteractionError::InvalidResponse);
        };
        if values.is_empty() {
            return Err(InteractionError::InvalidResponse);
        }
        if let Some(options) = &question.options
            && !question.is_other
            && values
                .iter()
                .any(|answer| !options.iter().any(|option| &option.label == answer))
        {
            return Err(InteractionError::InvalidResponse);
        }
    }
    Ok(())
}

fn validate_elicitation(
    fields: &[ElicitationField],
    content: &BTreeMap<String, Value>,
) -> Result<(), InteractionError> {
    if content
        .keys()
        .any(|id| !fields.iter().any(|field| &field.id == id))
    {
        return Err(InteractionError::InvalidResponse);
    }
    for field in fields {
        let Some(value) = content.get(&field.id) else {
            if field.required {
                return Err(InteractionError::InvalidResponse);
            }
            continue;
        };
        let valid = match field.kind {
            ElicitationFieldKind::Text => value.as_str().is_some_and(|value| {
                let length = value.chars().count();
                field
                    .min_length
                    .is_none_or(|minimum| length >= minimum as usize)
                    && field
                        .max_length
                        .is_none_or(|maximum| length <= maximum as usize)
                    && field
                        .format
                        .is_none_or(|format| valid_string_format(format, value))
            }),
            ElicitationFieldKind::Number => value
                .as_f64()
                .is_some_and(|value| valid_number_range(field, value)),
            ElicitationFieldKind::Integer => value
                .as_i64()
                .map(|value| value as f64)
                .or_else(|| value.as_u64().map(|value| value as f64))
                .is_some_and(|value| valid_number_range(field, value)),
            ElicitationFieldKind::Boolean => value.is_boolean(),
            ElicitationFieldKind::Select => value
                .as_str()
                .is_some_and(|selected| field.options.iter().any(|item| item.value == selected)),
            ElicitationFieldKind::MultiSelect => value.as_array().is_some_and(|selected| {
                field
                    .min_items
                    .is_none_or(|minimum| selected.len() >= minimum as usize)
                    && field
                        .max_items
                        .is_none_or(|maximum| selected.len() <= maximum as usize)
                    && selected.iter().all(|value| {
                        value.as_str().is_some_and(|selected| {
                            field.options.iter().any(|item| item.value == selected)
                        })
                    })
            }),
        };
        if !valid {
            return Err(InteractionError::InvalidResponse);
        }
    }
    Ok(())
}

fn valid_number_range(field: &ElicitationField, value: f64) -> bool {
    field
        .minimum
        .as_ref()
        .and_then(Value::as_f64)
        .is_none_or(|minimum| value >= minimum)
        && field
            .maximum
            .as_ref()
            .and_then(Value::as_f64)
            .is_none_or(|maximum| value <= maximum)
}

fn valid_string_format(format: ElicitationStringFormat, value: &str) -> bool {
    match format {
        ElicitationStringFormat::Email => {
            !value.chars().any(char::is_whitespace)
                && value.split_once('@').is_some_and(|(local, domain)| {
                    !local.is_empty() && !domain.is_empty() && !domain.contains('@')
                })
        }
        ElicitationStringFormat::Uri => value.split_once(':').is_some_and(|(scheme, rest)| {
            !rest.is_empty()
                && scheme.starts_with(char::is_alphabetic)
                && scheme
                    .chars()
                    .all(|character| character.is_ascii_alphanumeric() || "+-.".contains(character))
        }),
        ElicitationStringFormat::Date => valid_date(value),
        ElicitationStringFormat::DateTime => value
            .split_once('T')
            .is_some_and(|(date, time)| valid_date(date) && valid_date_time(time)),
    }
}

fn valid_date(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 10
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || bytes
            .iter()
            .enumerate()
            .any(|(index, byte)| index != 4 && index != 7 && !byte.is_ascii_digit())
    {
        return false;
    }
    let year = ascii_number(&bytes[0..4]);
    let month = ascii_number(&bytes[5..7]);
    let day = ascii_number(&bytes[8..10]);
    let leap = year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400));
    let maximum = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return false,
    };
    (1..=maximum).contains(&day)
}

fn valid_date_time(value: &str) -> bool {
    if let Some(time) = value.strip_suffix('Z') {
        return valid_time(time);
    }
    let Some((index, _)) = value
        .char_indices()
        .rev()
        .find(|(_, character)| matches!(character, '+' | '-'))
    else {
        return false;
    };
    let (time, offset) = value.split_at(index);
    let offset = &offset.as_bytes()[1..];
    let valid_offset = offset.len() == 5
        && offset[2] == b':'
        && offset
            .iter()
            .enumerate()
            .all(|(index, byte)| index == 2 || byte.is_ascii_digit())
        && ascii_number(&offset[0..2]) <= 23
        && ascii_number(&offset[3..5]) < 60;
    valid_offset && valid_time(time)
}

fn valid_time(time: &str) -> bool {
    let bytes = time.as_bytes();
    if bytes.len() < 8
        || bytes[2] != b':'
        || bytes[5] != b':'
        || bytes[0..2].iter().any(|byte| !byte.is_ascii_digit())
        || bytes[3..5].iter().any(|byte| !byte.is_ascii_digit())
        || bytes[6..8].iter().any(|byte| !byte.is_ascii_digit())
    {
        return false;
    }
    let fraction_valid = bytes.len() == 8
        || (bytes[8] == b'.'
            && bytes.len() > 9
            && bytes[9..].iter().all(|byte| byte.is_ascii_digit()));
    fraction_valid
        && ascii_number(&bytes[0..2]) < 24
        && ascii_number(&bytes[3..5]) < 60
        && ascii_number(&bytes[6..8]) < 60
}

fn ascii_number(bytes: &[u8]) -> u32 {
    bytes
        .iter()
        .fold(0, |value, byte| value * 10 + u32::from(byte - b'0'))
}

fn response_result(context: ResponseContext, response: InteractionResponse) -> Value {
    match (context, response) {
        (
            ResponseContext::Approval {
                legacy,
                mut choices,
            },
            InteractionResponse::Approval(decision),
        ) => {
            let decision = if legacy {
                match decision {
                    ApprovalDecision::Accept => "approved",
                    ApprovalDecision::AcceptForSession => "approved_for_session",
                    ApprovalDecision::AcceptWithExecpolicyAmendment
                    | ApprovalDecision::ApplyNetworkPolicyAmendment => {
                        unreachable!("legacy approvals do not advertise amendment decisions")
                    }
                    ApprovalDecision::Decline => "denied",
                    ApprovalDecision::Cancel => "abort",
                }
                .into()
            } else {
                choices
                    .remove(decision.wire_name())
                    .expect("approval choice was validated before removal")
            };
            json!({ "decision": decision })
        }
        (ResponseContext::UserInput { .. }, InteractionResponse::UserInput(answers)) => {
            answers.into_result()
        }
        (
            ResponseContext::Permission { requested },
            InteractionResponse::Permission(PermissionDecision::Grant { scope }),
        ) => json!({ "permissions": requested, "scope": scope.wire_name() }),
        (
            ResponseContext::Permission { .. },
            InteractionResponse::Permission(
                PermissionDecision::Decline | PermissionDecision::Cancel,
            ),
        ) => json!({ "permissions": {}, "scope": "turn" }),
        (
            ResponseContext::Elicitation { .. },
            InteractionResponse::Elicitation(ElicitationDecision::Accept(answers)),
        ) => json!({ "action": "accept", "content": answers.content, "_meta": null }),
        (
            ResponseContext::Elicitation { .. },
            InteractionResponse::Elicitation(ElicitationDecision::Decline),
        ) => json!({ "action": "decline", "content": null, "_meta": null }),
        (
            ResponseContext::Elicitation { .. },
            InteractionResponse::Elicitation(ElicitationDecision::Cancel),
        ) => json!({ "action": "cancel", "content": null, "_meta": null }),
        _ => unreachable!("response kind was validated before removal"),
    }
}

fn rejection_result(context: ResponseContext) -> Value {
    match context {
        ResponseContext::Approval { legacy: false, .. } => json!({ "decision": "decline" }),
        ResponseContext::Approval { legacy: true, .. } => json!({ "decision": "denied" }),
        ResponseContext::UserInput { .. } => json!({ "answers": {} }),
        ResponseContext::Permission { .. } => json!({ "permissions": {}, "scope": "turn" }),
        ResponseContext::Elicitation { .. } => {
            json!({ "action": "cancel", "content": null, "_meta": null })
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, Error, PartialEq)]
pub enum InteractionError {
    #[error("interaction is not pending")]
    NotPending,
    #[error("interaction response kind does not match the pending request")]
    ResponseKindMismatch,
    #[error("interaction response content is invalid")]
    InvalidResponse,
}

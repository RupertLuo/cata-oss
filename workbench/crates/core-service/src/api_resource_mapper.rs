//! Maps Runtime and projection values to Local API response resources.

use catalyst_local_api::{
    ApprovalChoiceResource, ApprovalPersistenceMatchResource, ApprovalPersistenceScopeResource,
    CapabilityKindResource, CapabilityResource, ElicitationFieldKindResource,
    ElicitationFieldResource, ElicitationModeResource, ElicitationOptionResource,
    ElicitationStringFormatResource, FileChangeResource, InteractionKindResource,
    ItemDetailResource, ItemKindResource, ItemResource, ItemStateResource,
    NetworkPolicyActionResource, PendingInteractionResource, SelectedSkillResource, ThreadResource,
    TurnAttachmentEntryKindResource, TurnAttachmentKindResource, TurnAttachmentResource,
    TurnInputResource, TurnPresentationResource, TurnResource, TurnStartResource,
    TurnStateResource, UserInputOptionResource, UserInputQuestionResource, VisibleSkillResource,
    WebSearchActionKindResource,
};
use catalyst_projections::{
    ItemKind, ItemState, ThreadView, TurnAttachmentEntryKindView, TurnAttachmentKindView,
    TurnAttachmentView, TurnState, WebSearchActionKind,
};
use catalyst_protocol::{
    CapabilityPackageKind, CapabilityPackageSnapshot, CatalystTurnStartResponse,
};

use crate::{
    ApprovalPersistenceMatchView, ApprovalPersistenceScopeView, ElicitationFieldKindView,
    ElicitationModeView, ElicitationStringFormatView, InteractionKind, NetworkPolicyActionView,
    PendingInteractionView,
};

// These limits mirror the Renderer conversation-resource contract, whose string
// lengths are measured in UTF-16 code units. Truncation happens only while
// shaping a Local API response: the Runtime projection and persisted history
// retain the original value for recovery and diagnostics.
pub(crate) const THREAD_NAME_MAX_UTF16_CODE_UNITS: usize = 1_000;
pub(crate) const THREAD_PREVIEW_MAX_UTF16_CODE_UNITS: usize = 100_000;
const TURN_ERROR_MAX_UTF16_CODE_UNITS: usize = 100_000;
const ITEM_CONTENT_MAX_UTF16_CODE_UNITS: usize = 1_000_000;
const ITEM_DETAIL_LABEL_MAX_UTF16_CODE_UNITS: usize = 10_000;
const FILE_CHANGE_DIFF_MAX_UTF16_CODE_UNITS: usize = 5_000_000;
const LOCAL_API_TEXT_TRUNCATION_MARKER: &str = "\n[truncated]";

pub(crate) fn bounded_api_text(value: String, maximum_utf16_code_units: usize) -> String {
    // UTF-8 is never shorter than UTF-16, so this cheap path also proves that
    // the Renderer limit is satisfied.
    if value.len() <= maximum_utf16_code_units {
        return value;
    }

    let marker_utf16_code_units = LOCAL_API_TEXT_TRUNCATION_MARKER.encode_utf16().count();
    let content_limit = maximum_utf16_code_units.saturating_sub(marker_utf16_code_units);
    let mut used_utf16_code_units = 0;
    let mut truncation_end = 0;

    for (start, character) in value.char_indices() {
        let next_utf16_code_units = used_utf16_code_units + character.len_utf16();
        if next_utf16_code_units > maximum_utf16_code_units {
            let mut truncated = value[..truncation_end].to_owned();
            truncated.push_str(LOCAL_API_TEXT_TRUNCATION_MARKER);
            return truncated;
        }
        used_utf16_code_units = next_utf16_code_units;
        if used_utf16_code_units <= content_limit {
            truncation_end = start + character.len_utf8();
        }
    }

    value
}

fn bounded_optional_api_text(
    value: Option<String>,
    maximum_utf16_code_units: usize,
) -> Option<String> {
    value.map(|text| bounded_api_text(text, maximum_utf16_code_units))
}

fn bounded_api_texts(values: Vec<String>, maximum_utf16_code_units: usize) -> Vec<String> {
    values
        .into_iter()
        .map(|value| bounded_api_text(value, maximum_utf16_code_units))
        .collect()
}

pub fn map_thread_resource(thread: ThreadView) -> ThreadResource {
    let turns = thread
        .turns
        .into_iter()
        .map(|turn| {
            let input = turn.input.map(|input| TurnInputResource {
                client_request_id: input.client_request_id,
                attachments: input
                    .attachments
                    .into_iter()
                    .map(map_attachment_resource)
                    .collect(),
            });
            TurnResource {
                input,
                id: turn.id,
                state: match turn.state {
                    TurnState::InProgress => TurnStateResource::InProgress,
                    TurnState::Completed => TurnStateResource::Completed,
                    TurnState::Interrupted => TurnStateResource::Interrupted,
                    TurnState::Failed => TurnStateResource::Failed,
                },
                items: turn
                    .items
                    .into_iter()
                    .map(|item| ItemResource {
                        id: item.id,
                        kind: match item.kind {
                            ItemKind::UserMessage => ItemKindResource::UserMessage,
                            ItemKind::HookPrompt => ItemKindResource::HookPrompt,
                            ItemKind::AgentMessage => ItemKindResource::AgentMessage,
                            ItemKind::Reasoning => ItemKindResource::Reasoning,
                            ItemKind::CommandExecution => ItemKindResource::CommandExecution,
                            ItemKind::FileChange => ItemKindResource::FileChange,
                            ItemKind::McpToolCall => ItemKindResource::McpToolCall,
                            ItemKind::DynamicToolCall => ItemKindResource::DynamicToolCall,
                            ItemKind::UserInput => ItemKindResource::UserInput,
                            ItemKind::CollabAgentToolCall => ItemKindResource::CollabAgentToolCall,
                            ItemKind::SubAgentActivity => ItemKindResource::SubAgentActivity,
                            ItemKind::WebSearch => ItemKindResource::WebSearch,
                            ItemKind::Plan => ItemKindResource::Plan,
                            ItemKind::ImageView => ItemKindResource::ImageView,
                            ItemKind::Sleep => ItemKindResource::Sleep,
                            ItemKind::ImageGeneration => ItemKindResource::ImageGeneration,
                            ItemKind::ReviewMode => ItemKindResource::ReviewMode,
                            ItemKind::ContextCompaction => ItemKindResource::ContextCompaction,
                            ItemKind::Unknown => ItemKindResource::Unknown,
                        },
                        state: match item.state {
                            ItemState::Streaming => ItemStateResource::Streaming,
                            ItemState::Completed => ItemStateResource::Completed,
                        },
                        text: bounded_optional_api_text(
                            item.text,
                            ITEM_CONTENT_MAX_UTF16_CODE_UNITS,
                        ),
                        reasoning_summary: bounded_api_texts(
                            item.reasoning_summary,
                            ITEM_CONTENT_MAX_UTF16_CODE_UNITS,
                        ),
                        reasoning_content: bounded_api_texts(
                            item.reasoning_content,
                            ITEM_CONTENT_MAX_UTF16_CODE_UNITS,
                        ),
                        command: bounded_optional_api_text(
                            item.command,
                            ITEM_CONTENT_MAX_UTF16_CODE_UNITS,
                        ),
                        cwd: item.cwd,
                        output: bounded_optional_api_text(
                            item.output,
                            ITEM_CONTENT_MAX_UTF16_CODE_UNITS,
                        ),
                        exit_code: item.exit_code,
                        input_summary: bounded_optional_api_text(
                            item.input_summary,
                            ITEM_CONTENT_MAX_UTF16_CODE_UNITS,
                        ),
                        error_message: bounded_optional_api_text(
                            item.error_message,
                            ITEM_CONTENT_MAX_UTF16_CODE_UNITS,
                        ),
                        details: item
                            .details
                            .into_iter()
                            .map(|detail| ItemDetailResource {
                                label: bounded_api_text(
                                    detail.label,
                                    ITEM_DETAIL_LABEL_MAX_UTF16_CODE_UNITS,
                                ),
                                value: bounded_api_text(
                                    detail.value,
                                    ITEM_CONTENT_MAX_UTF16_CODE_UNITS,
                                ),
                            })
                            .collect(),
                        file_changes: item
                            .file_changes
                            .into_iter()
                            .map(|change| FileChangeResource {
                                path: change.path,
                                kind: change.kind,
                                diff: bounded_api_text(
                                    change.diff,
                                    FILE_CHANGE_DIFF_MAX_UTF16_CODE_UNITS,
                                ),
                                move_path: change.move_path,
                            })
                            .collect(),
                        progress_messages: bounded_api_texts(
                            item.progress_messages,
                            ITEM_CONTENT_MAX_UTF16_CODE_UNITS,
                        ),
                        terminal_interaction_count: item.terminal_interaction_count,
                        tool_namespace: item.tool_namespace,
                        tool_name: item.tool_name,
                        tool_success: item.tool_success,
                        web_search_action: item.web_search_action.map(|action| match action {
                            WebSearchActionKind::Search => WebSearchActionKindResource::Search,
                            WebSearchActionKind::OpenPage => WebSearchActionKindResource::OpenPage,
                            WebSearchActionKind::FindInPage => {
                                WebSearchActionKindResource::FindInPage
                            }
                            WebSearchActionKind::Other => WebSearchActionKindResource::Other,
                        }),
                        web_search_queries: bounded_api_texts(
                            item.web_search_queries,
                            ITEM_CONTENT_MAX_UTF16_CODE_UNITS,
                        ),
                        web_search_url: item.web_search_url,
                        web_search_pattern: bounded_optional_api_text(
                            item.web_search_pattern,
                            ITEM_CONTENT_MAX_UTF16_CODE_UNITS,
                        ),
                        duration_ms: item.duration_ms,
                        activity_status: item.activity_status,
                        saved_path: item.saved_path,
                        result_available: item.result_available,
                        diagnostic_code: item.diagnostic_code,
                    })
                    .collect(),
                started_at: turn.started_at,
                completed_at: turn.completed_at,
                duration_ms: turn.duration_ms,
                error_message: bounded_optional_api_text(
                    turn.error_message,
                    TURN_ERROR_MAX_UTF16_CODE_UNITS,
                ),
            }
        })
        .collect();
    ThreadResource {
        id: thread.id,
        name: bounded_optional_api_text(thread.name, THREAD_NAME_MAX_UTF16_CODE_UNITS),
        preview: bounded_api_text(thread.preview, THREAD_PREVIEW_MAX_UTF16_CODE_UNITS),
        ephemeral: thread.ephemeral,
        model_provider: thread.model_provider,
        model: thread.model,
        reasoning_effort: thread
            .reasoning_effort
            .as_deref()
            .and_then(|effort| match effort {
                "low" => Some(catalyst_local_api::ReasoningEffortResource::Low),
                "medium" => Some(catalyst_local_api::ReasoningEffortResource::Medium),
                "high" => Some(catalyst_local_api::ReasoningEffortResource::High),
                "xhigh" => Some(catalyst_local_api::ReasoningEffortResource::Xhigh),
                "max" => Some(catalyst_local_api::ReasoningEffortResource::Max),
                _ => None,
            }),
        cwd: thread.cwd,
        thread_source: thread.thread_source,
        updated_at: thread.updated_at,
        recency_at: thread.recency_at,
        turns,
    }
}

fn map_attachment_resource(attachment: TurnAttachmentView) -> TurnAttachmentResource {
    TurnAttachmentResource {
        name: attachment.name,
        path: attachment.path,
        kind: match attachment.kind {
            TurnAttachmentKindView::File => TurnAttachmentKindResource::File,
            TurnAttachmentKindView::Image => TurnAttachmentKindResource::Image,
        },
        entry_kind: match attachment.entry_kind {
            TurnAttachmentEntryKindView::File => TurnAttachmentEntryKindResource::File,
            TurnAttachmentEntryKindView::Directory => TurnAttachmentEntryKindResource::Directory,
        },
        files: attachment
            .files
            .into_iter()
            .map(map_attachment_resource)
            .collect(),
    }
}

pub fn map_capability_resource(capability: CapabilityPackageSnapshot) -> CapabilityResource {
    CapabilityResource {
        id: capability.id,
        version: capability.version,
        kind: match capability.kind {
            CapabilityPackageKind::Skill => CapabilityKindResource::Skill,
            CapabilityPackageKind::InternalSkill => CapabilityKindResource::InternalSkill,
        },
    }
}

pub fn map_turn_start_resource(turn: CatalystTurnStartResponse) -> TurnStartResource {
    let input = turn.input;
    TurnStartResource {
        client_request_id: turn.client_request_id,
        thread_id: turn.thread_id,
        turn_id: turn.turn_id,
        presentation: TurnPresentationResource {
            visible_skills: turn
                .presentation
                .visible_skills
                .into_iter()
                .map(|skill| VisibleSkillResource {
                    id: skill.id,
                    version: skill.version,
                    display_name: skill.display_name,
                })
                .collect(),
            selected_skills: turn
                .presentation
                .selected_skills
                .into_iter()
                .map(|skill| SelectedSkillResource {
                    id: skill.id,
                    version: skill.version,
                    display_name: skill.display_name,
                    source: skill.source,
                })
                .collect(),
        },
        input: TurnInputResource {
            client_request_id: input.client_request_id,
            attachments: input
                .attachments
                .into_iter()
                .map(map_protocol_attachment_resource)
                .collect(),
        },
    }
}

fn map_protocol_attachment_resource(
    attachment: catalyst_protocol::TurnAttachmentSnapshot,
) -> TurnAttachmentResource {
    TurnAttachmentResource {
        name: attachment.name,
        path: attachment.path,
        kind: match attachment.kind {
            catalyst_protocol::TurnAttachmentKindSnapshot::File => TurnAttachmentKindResource::File,
            catalyst_protocol::TurnAttachmentKindSnapshot::Image => {
                TurnAttachmentKindResource::Image
            }
        },
        entry_kind: match attachment.entry_kind {
            catalyst_protocol::TurnAttachmentEntryKindSnapshot::File => {
                TurnAttachmentEntryKindResource::File
            }
            catalyst_protocol::TurnAttachmentEntryKindSnapshot::Directory => {
                TurnAttachmentEntryKindResource::Directory
            }
        },
        files: attachment
            .files
            .into_iter()
            .map(map_protocol_attachment_resource)
            .collect(),
    }
}

pub fn map_interaction_resource(interaction: PendingInteractionView) -> PendingInteractionResource {
    PendingInteractionResource {
        id: interaction.id.as_str().to_string(),
        expires_at_ms: interaction.expires_at_ms,
        kind: match interaction.kind {
            InteractionKind::CommandApproval => InteractionKindResource::CommandApproval,
            InteractionKind::FileApproval => InteractionKindResource::FileApproval,
            InteractionKind::UserInput => InteractionKindResource::UserInput,
            InteractionKind::PermissionApproval => InteractionKindResource::PermissionApproval,
            InteractionKind::McpElicitation => InteractionKindResource::McpElicitation,
        },
        thread_id: interaction.thread_id,
        turn_id: interaction.turn_id,
        item_id: interaction.item_id,
        command: interaction.command,
        cwd: interaction.cwd,
        reason: interaction.reason,
        grant_root: interaction.grant_root,
        questions: interaction
            .questions
            .into_iter()
            .map(|question| UserInputQuestionResource {
                id: question.id,
                header: question.header,
                question: question.question,
                is_other: question.is_other,
                is_secret: question.is_secret,
                options: question
                    .options
                    .into_iter()
                    .map(|option| UserInputOptionResource {
                        label: option.label,
                        description: option.description,
                    })
                    .collect(),
            })
            .collect(),
        requested_network: interaction.requested_network,
        read_paths: interaction.read_paths,
        write_paths: interaction.write_paths,
        server_name: interaction.server_name,
        elicitation_mode: interaction.elicitation_mode.map(|mode| match mode {
            ElicitationModeView::Form => ElicitationModeResource::Form,
            ElicitationModeView::OpenAiForm => ElicitationModeResource::OpenAiForm,
            ElicitationModeView::Url => ElicitationModeResource::Url,
        }),
        message: interaction.message,
        elicitation_fields: interaction
            .elicitation_fields
            .into_iter()
            .map(|field| ElicitationFieldResource {
                id: field.id,
                title: field.title,
                description: field.description,
                required: field.required,
                kind: match field.kind {
                    ElicitationFieldKindView::Text => ElicitationFieldKindResource::Text,
                    ElicitationFieldKindView::Number => ElicitationFieldKindResource::Number,
                    ElicitationFieldKindView::Integer => ElicitationFieldKindResource::Integer,
                    ElicitationFieldKindView::Boolean => ElicitationFieldKindResource::Boolean,
                    ElicitationFieldKindView::Select => ElicitationFieldKindResource::Select,
                    ElicitationFieldKindView::MultiSelect => {
                        ElicitationFieldKindResource::MultiSelect
                    }
                },
                options: field
                    .options
                    .into_iter()
                    .map(|option| ElicitationOptionResource {
                        value: option.value,
                        label: option.label,
                    })
                    .collect(),
                min_length: field.min_length,
                max_length: field.max_length,
                format: field.format.map(|format| match format {
                    ElicitationStringFormatView::Email => ElicitationStringFormatResource::Email,
                    ElicitationStringFormatView::Uri => ElicitationStringFormatResource::Uri,
                    ElicitationStringFormatView::Date => ElicitationStringFormatResource::Date,
                    ElicitationStringFormatView::DateTime => {
                        ElicitationStringFormatResource::DateTime
                    }
                }),
                minimum: field.minimum,
                maximum: field.maximum,
                min_items: field.min_items,
                max_items: field.max_items,
                default_value: field.default_value,
            })
            .collect(),
        url: interaction.url,
        approval_choices: interaction
            .approval_choices
            .into_iter()
            .map(|choice| ApprovalChoiceResource {
                id: choice.id,
                label: choice.label,
                persistence_scope: choice.persistence_scope.map(|scope| match scope {
                    ApprovalPersistenceScopeView::ExecPolicy => {
                        ApprovalPersistenceScopeResource::ExecPolicy
                    }
                    ApprovalPersistenceScopeView::NetworkPolicy => {
                        ApprovalPersistenceScopeResource::NetworkPolicy
                    }
                }),
                persistence_match: choice.persistence_match.map(|effect| match effect {
                    ApprovalPersistenceMatchView::ExecPolicy { pattern } => {
                        ApprovalPersistenceMatchResource::ExecPolicy { pattern }
                    }
                    ApprovalPersistenceMatchView::NetworkPolicy { host, action } => {
                        ApprovalPersistenceMatchResource::NetworkPolicy {
                            host,
                            action: match action {
                                NetworkPolicyActionView::Allow => {
                                    NetworkPolicyActionResource::Allow
                                }
                                NetworkPolicyActionView::Deny => NetworkPolicyActionResource::Deny,
                            },
                        }
                    }
                }),
            })
            .collect(),
        elicitation_renderable: interaction.elicitation_renderable,
    }
}

#[cfg(test)]
mod tests {
    use super::{
        ITEM_CONTENT_MAX_UTF16_CODE_UNITS, LOCAL_API_TEXT_TRUNCATION_MARKER, map_thread_resource,
    };
    use catalyst_projections::{ItemKind, ItemState, ItemView, ThreadView, TurnState, TurnView};

    #[test]
    fn thread_resource_bounds_oversized_command_output_at_a_unicode_boundary() {
        // The cap falls in the middle of a UTF-8 code point when treated as a
        // byte offset. This must produce a readable API resource, not panic or
        // make the Renderer reject the whole thread history page.
        let oversized = "中".repeat(ITEM_CONTENT_MAX_UTF16_CODE_UNITS + 1);
        let resource = map_thread_resource(ThreadView {
            id: "thread-1".to_owned(),
            name: None,
            preview: "large command".to_owned(),
            ephemeral: false,
            model_provider: "catalyst".to_owned(),
            model: None,
            reasoning_effort: None,
            cwd: "/workspace".to_owned(),
            thread_source: None,
            updated_at: None,
            recency_at: None,
            turns: vec![TurnView {
                id: "turn-1".to_owned(),
                state: TurnState::Completed,
                items: vec![ItemView {
                    id: "command-1".to_owned(),
                    kind: ItemKind::CommandExecution,
                    state: ItemState::Completed,
                    text: None,
                    reasoning_summary: Vec::new(),
                    reasoning_content: Vec::new(),
                    command: Some(oversized.clone()),
                    cwd: None,
                    output: Some(oversized),
                    exit_code: Some(0),
                    input_summary: None,
                    error_message: None,
                    details: Vec::new(),
                    file_changes: Vec::new(),
                    progress_messages: Vec::new(),
                    terminal_interaction_count: 0,
                    tool_namespace: None,
                    tool_name: None,
                    tool_success: None,
                    web_search_action: None,
                    web_search_queries: Vec::new(),
                    web_search_url: None,
                    web_search_pattern: None,
                    duration_ms: None,
                    activity_status: None,
                    saved_path: None,
                    result_available: None,
                    diagnostic_code: None,
                }],
                input: None,
                started_at: None,
                completed_at: None,
                duration_ms: None,
                error_message: None,
            }],
        });

        let item = &resource.turns[0].items[0];
        let marker_utf16_code_units = LOCAL_API_TEXT_TRUNCATION_MARKER.encode_utf16().count();
        for value in [item.command.as_deref(), item.output.as_deref()] {
            let value = value.expect("mapped command content");
            assert_eq!(
                value.encode_utf16().count(),
                ITEM_CONTENT_MAX_UTF16_CODE_UNITS
            );
            let prefix = value
                .strip_suffix(LOCAL_API_TEXT_TRUNCATION_MARKER)
                .unwrap();
            assert_eq!(
                prefix,
                "中".repeat(ITEM_CONTENT_MAX_UTF16_CODE_UNITS - marker_utf16_code_units)
            );
        }
    }
}

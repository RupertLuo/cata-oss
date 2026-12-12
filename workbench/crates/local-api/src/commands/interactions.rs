use std::collections::BTreeMap;
use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::TurnInputResource;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ApprovalDecisionResource {
    Accept,
    AcceptForSession,
    AcceptWithExecpolicyAmendment,
    ApplyNetworkPolicyAmendment,
    Decline,
    Cancel,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PermissionDecisionResource {
    Grant,
    Decline,
    Cancel,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PermissionGrantScopeResource {
    Turn,
    Session,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ElicitationActionResource {
    Accept,
    Decline,
    Cancel,
}

#[derive(Clone, Eq, PartialEq)]
pub enum InteractionResponseRequest {
    Approval {
        decision: ApprovalDecisionResource,
    },
    UserInput {
        answers: BTreeMap<String, Vec<String>>,
    },
    Permission {
        decision: PermissionDecisionResource,
        scope: Option<PermissionGrantScopeResource>,
    },
    Elicitation {
        action: ElicitationActionResource,
        content: BTreeMap<String, Value>,
    },
}

impl Serialize for InteractionResponseRequest {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        use serde::ser::SerializeMap;

        match self {
            Self::Approval { decision } => {
                let mut map = serializer.serialize_map(Some(2))?;
                map.serialize_entry("type", "approval")?;
                map.serialize_entry("decision", decision)?;
                map.end()
            }
            Self::UserInput { answers } => {
                let mut map = serializer.serialize_map(Some(2))?;
                map.serialize_entry("type", "userInput")?;
                map.serialize_entry("answers", answers)?;
                map.end()
            }
            Self::Permission { decision, scope } => {
                let grant = *decision == PermissionDecisionResource::Grant;
                let mut map = serializer.serialize_map(Some(if grant { 3 } else { 2 }))?;
                map.serialize_entry("type", "permission")?;
                map.serialize_entry("decision", decision)?;
                if grant {
                    let scope = scope.as_ref().ok_or_else(|| {
                        serde::ser::Error::custom("permission grant requires scope")
                    })?;
                    map.serialize_entry("scope", scope)?;
                }
                map.end()
            }
            Self::Elicitation { action, content } => {
                let accept = *action == ElicitationActionResource::Accept;
                let mut map = serializer.serialize_map(Some(if accept { 3 } else { 2 }))?;
                map.serialize_entry("type", "elicitation")?;
                map.serialize_entry("action", action)?;
                if accept {
                    map.serialize_entry("content", content)?;
                }
                map.end()
            }
        }
    }
}

impl<'de> Deserialize<'de> for InteractionResponseRequest {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let value = Value::deserialize(deserializer)?;
        let kind = value
            .get("type")
            .and_then(Value::as_str)
            .ok_or_else(|| serde::de::Error::custom("interaction response type is required"))?;
        match kind {
            "approval" => {
                #[derive(Deserialize)]
                #[serde(deny_unknown_fields)]
                struct Wire {
                    #[serde(rename = "type")]
                    _type: String,
                    decision: ApprovalDecisionResource,
                }
                let wire: Wire = serde_json::from_value(value).map_err(serde::de::Error::custom)?;
                Ok(Self::Approval {
                    decision: wire.decision,
                })
            }
            "userInput" => {
                #[derive(Deserialize)]
                #[serde(deny_unknown_fields)]
                struct Wire {
                    #[serde(rename = "type")]
                    _type: String,
                    answers: BTreeMap<String, Vec<String>>,
                }
                let wire: Wire = serde_json::from_value(value).map_err(serde::de::Error::custom)?;
                Ok(Self::UserInput {
                    answers: wire.answers,
                })
            }
            "permission" => {
                let decision = value
                    .get("decision")
                    .and_then(Value::as_str)
                    .ok_or_else(|| serde::de::Error::custom("permission decision is required"))?;
                if decision == "grant" {
                    #[derive(Deserialize)]
                    #[serde(deny_unknown_fields)]
                    struct GrantWire {
                        #[serde(rename = "type")]
                        _type: String,
                        decision: PermissionDecisionResource,
                        scope: PermissionGrantScopeResource,
                    }
                    let wire: GrantWire =
                        serde_json::from_value(value).map_err(serde::de::Error::custom)?;
                    if wire.decision != PermissionDecisionResource::Grant {
                        return Err(serde::de::Error::custom("invalid permission grant"));
                    }
                    Ok(Self::Permission {
                        decision: wire.decision,
                        scope: Some(wire.scope),
                    })
                } else {
                    #[derive(Deserialize)]
                    #[serde(deny_unknown_fields)]
                    struct RejectWire {
                        #[serde(rename = "type")]
                        _type: String,
                        decision: PermissionDecisionResource,
                    }
                    let wire: RejectWire =
                        serde_json::from_value(value).map_err(serde::de::Error::custom)?;
                    if wire.decision == PermissionDecisionResource::Grant {
                        return Err(serde::de::Error::custom("permission grant requires scope"));
                    }
                    Ok(Self::Permission {
                        decision: wire.decision,
                        scope: None,
                    })
                }
            }
            "elicitation" => {
                let action = value
                    .get("action")
                    .and_then(Value::as_str)
                    .ok_or_else(|| serde::de::Error::custom("elicitation action is required"))?;
                if action == "accept" {
                    #[derive(Deserialize)]
                    #[serde(deny_unknown_fields)]
                    struct AcceptWire {
                        #[serde(rename = "type")]
                        _type: String,
                        action: ElicitationActionResource,
                        content: BTreeMap<String, Value>,
                    }
                    let wire: AcceptWire =
                        serde_json::from_value(value).map_err(serde::de::Error::custom)?;
                    if wire.action != ElicitationActionResource::Accept {
                        return Err(serde::de::Error::custom("invalid elicitation accept"));
                    }
                    Ok(Self::Elicitation {
                        action: wire.action,
                        content: wire.content,
                    })
                } else {
                    #[derive(Deserialize)]
                    #[serde(deny_unknown_fields)]
                    struct RejectWire {
                        #[serde(rename = "type")]
                        _type: String,
                        action: ElicitationActionResource,
                    }
                    let wire: RejectWire =
                        serde_json::from_value(value).map_err(serde::de::Error::custom)?;
                    if wire.action == ElicitationActionResource::Accept {
                        return Err(serde::de::Error::custom(
                            "elicitation accept requires content",
                        ));
                    }
                    Ok(Self::Elicitation {
                        action: wire.action,
                        content: BTreeMap::new(),
                    })
                }
            }
            _ => Err(serde::de::Error::custom(
                "unsupported interaction response type",
            )),
        }
    }
}

impl fmt::Debug for InteractionResponseRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Approval { decision } => formatter
                .debug_struct("Approval")
                .field("decision", decision)
                .finish(),
            Self::UserInput { answers } => formatter
                .debug_struct("UserInput")
                .field("answer_count", &answers.len())
                .field("answers", &"[REDACTED]")
                .finish(),
            Self::Permission { decision, scope } => formatter
                .debug_struct("Permission")
                .field("decision", decision)
                .field("scope", scope)
                .finish(),
            Self::Elicitation { action, content } => formatter
                .debug_struct("Elicitation")
                .field("action", action)
                .field("field_count", &content.len())
                .field("content", &"[REDACTED]")
                .finish(),
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VisibleSkillResource {
    pub id: String,
    pub version: String,
    pub display_name: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectedSkillResource {
    pub id: String,
    pub version: String,
    pub display_name: String,
    pub source: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnPresentationResource {
    pub visible_skills: Vec<VisibleSkillResource>,
    pub selected_skills: Vec<SelectedSkillResource>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnStartResource {
    pub client_request_id: String,
    pub thread_id: String,
    pub turn_id: String,
    pub presentation: TurnPresentationResource,
    pub input: TurnInputResource,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum InteractionKindResource {
    CommandApproval,
    FileApproval,
    UserInput,
    PermissionApproval,
    McpElicitation,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ElicitationModeResource {
    Form,
    OpenAiForm,
    Url,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ElicitationFieldKindResource {
    Text,
    Number,
    Integer,
    Boolean,
    Select,
    MultiSelect,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ElicitationStringFormatResource {
    Email,
    Uri,
    Date,
    DateTime,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct ElicitationOptionResource {
    pub value: String,
    pub label: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalChoiceResource {
    pub id: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub persistence_scope: Option<ApprovalPersistenceScopeResource>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub persistence_match: Option<ApprovalPersistenceMatchResource>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ApprovalPersistenceScopeResource {
    ExecPolicy,
    NetworkPolicy,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ApprovalPersistenceMatchResource {
    ExecPolicy {
        pattern: Vec<String>,
    },
    NetworkPolicy {
        host: String,
        action: NetworkPolicyActionResource,
    },
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum NetworkPolicyActionResource {
    Allow,
    Deny,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ElicitationFieldResource {
    pub id: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub required: bool,
    pub kind: ElicitationFieldKindResource,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<ElicitationOptionResource>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_length: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_length: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub format: Option<ElicitationStringFormatResource>,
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
#[serde(rename_all = "camelCase")]
pub struct UserInputOptionResource {
    pub label: String,
    pub description: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UserInputQuestionResource {
    pub id: String,
    pub header: String,
    pub question: String,
    pub is_other: bool,
    pub is_secret: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<UserInputOptionResource>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingInteractionResource {
    pub id: String,
    pub expires_at_ms: u64,
    pub kind: InteractionKindResource,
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
    pub questions: Vec<UserInputQuestionResource>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requested_network: Option<bool>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub read_paths: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub write_paths: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub elicitation_mode: Option<ElicitationModeResource>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub elicitation_fields: Vec<ElicitationFieldResource>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub approval_choices: Vec<ApprovalChoiceResource>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub elicitation_renderable: Option<bool>,
}

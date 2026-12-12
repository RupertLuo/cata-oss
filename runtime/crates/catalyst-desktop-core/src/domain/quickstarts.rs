use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};

use crate::domain::skills::AtomicSkillRef;

#[derive(Clone, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(transparent)]
pub struct QuickStartId(String);

impl QuickStartId {
    pub fn new(value: impl Into<String>) -> Result<Self, QuickStartDefinitionError> {
        let value = value.into();
        if value.is_empty()
            || value
                .bytes()
                .any(|byte| !(byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-'))
        {
            return Err(QuickStartDefinitionError::InvalidId);
        }
        Ok(Self(value))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct QuickStartDefinition {
    pub id: QuickStartId,
    pub version: String,
    pub label: String,
    pub description: String,
    pub prompt_template: String,
    pub input_fields: Vec<QuickStartInputField>,
    pub atomic_skill: Option<AtomicSkillRef>,
    pub allowed_artifact_kinds: Vec<String>,
    pub output_format: String,
}

impl QuickStartDefinition {
    pub(crate) fn validate(&self) -> Result<(), QuickStartDefinitionError> {
        if !is_semver(&self.version) {
            return Err(QuickStartDefinitionError::InvalidVersion);
        }
        for value in [
            &self.label,
            &self.description,
            &self.prompt_template,
            &self.output_format,
        ] {
            if value.trim().is_empty() {
                return Err(QuickStartDefinitionError::EmptyText);
            }
        }
        if self.allowed_artifact_kinds.is_empty() {
            return Err(QuickStartDefinitionError::EmptyCollection);
        }
        let mut fields = BTreeSet::new();
        for field in &self.input_fields {
            if field.id.trim().is_empty()
                || field.label.trim().is_empty()
                || !fields.insert(field.id.as_str())
            {
                return Err(QuickStartDefinitionError::InvalidInputField);
            }
            let mut option_values = BTreeSet::new();
            if field.options.iter().any(|option| {
                option.value.trim().is_empty()
                    || option.label.trim().is_empty()
                    || !option_values.insert(option.value.as_str())
            }) {
                return Err(QuickStartDefinitionError::InvalidInputField);
            }
            match field.kind {
                QuickStartInputKind::Select => {
                    if field.options.is_empty()
                        || field.default_value.as_ref().is_some_and(|value| {
                            !field.options.iter().any(|option| option.value == *value)
                        })
                    {
                        return Err(QuickStartDefinitionError::InvalidInputField);
                    }
                }
                QuickStartInputKind::YearRange => {
                    let Some((minimum, maximum)) = field.minimum.zip(field.maximum) else {
                        return Err(QuickStartDefinitionError::InvalidInputField);
                    };
                    if minimum > maximum || !field.options.is_empty() {
                        return Err(QuickStartDefinitionError::InvalidInputField);
                    }
                    if let Some(value) = &field.default_value {
                        let years = value
                            .split('—')
                            .map(str::parse::<i32>)
                            .collect::<Result<Vec<_>, _>>()
                            .map_err(|_| QuickStartDefinitionError::InvalidInputField)?;
                        if years.len() != 2 {
                            return Err(QuickStartDefinitionError::InvalidInputField);
                        }
                        if years[0] < minimum || years[1] > maximum || years[0] > years[1] {
                            return Err(QuickStartDefinitionError::InvalidInputField);
                        }
                    }
                }
                QuickStartInputKind::Text | QuickStartInputKind::LongText => {
                    if !field.options.is_empty()
                        || field.minimum.is_some()
                        || field.maximum.is_some()
                    {
                        return Err(QuickStartDefinitionError::InvalidInputField);
                    }
                }
            }
        }
        if self
            .allowed_artifact_kinds
            .iter()
            .any(|kind| kind.trim().is_empty())
            || self
                .allowed_artifact_kinds
                .iter()
                .collect::<BTreeSet<_>>()
                .len()
                != self.allowed_artifact_kinds.len()
        {
            return Err(QuickStartDefinitionError::InvalidArtifactKinds);
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QuickStartInputField {
    pub id: String,
    pub label: String,
    pub kind: QuickStartInputKind,
    pub required: bool,
    #[serde(default)]
    pub placeholder: Option<String>,
    #[serde(default)]
    pub help_text: Option<String>,
    #[serde(default)]
    pub default_value: Option<String>,
    #[serde(default)]
    pub options: Vec<QuickStartInputOption>,
    #[serde(default)]
    pub minimum: Option<i32>,
    #[serde(default)]
    pub maximum: Option<i32>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QuickStartInputOption {
    pub value: String,
    pub label: String,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum QuickStartInputKind {
    Text,
    LongText,
    Select,
    YearRange,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AtomicSkillSelector {
    pub skill_id: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QuickStartRunSnapshot {
    pub run_id: String,
    pub definition: QuickStartDefinition,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum QuickStartHistoryStatus {
    Accepted,
    Failed,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickStartHistorySummary {
    pub thread_id: Option<String>,
    pub turn_id: Option<String>,
    pub quickstart_id: String,
    pub title: String,
    pub status: QuickStartHistoryStatus,
    pub updated_at: i64,
}

impl QuickStartRunSnapshot {
    pub fn new(run_id: impl Into<String>, definition: QuickStartDefinition) -> Self {
        Self {
            run_id: run_id.into(),
            definition,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, thiserror::Error)]
pub enum QuickStartDefinitionError {
    #[error("QuickStart id is invalid")]
    InvalidId,
    #[error("QuickStart version is invalid")]
    InvalidVersion,
    #[error("QuickStart text is empty")]
    EmptyText,
    #[error("QuickStart collection is empty")]
    EmptyCollection,
    #[error("QuickStart input field is invalid")]
    InvalidInputField,
    #[error("QuickStart artifact kinds are invalid")]
    InvalidArtifactKinds,
}

fn is_semver(value: &str) -> bool {
    let parts = value.split('.').collect::<Vec<_>>();
    parts.len() == 3
        && parts
            .iter()
            .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
}

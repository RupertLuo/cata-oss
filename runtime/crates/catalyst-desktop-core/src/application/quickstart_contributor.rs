use std::collections::{BTreeMap, BTreeSet};

use crate::application::prompt_assembly::{PromptBlock, PromptProvenance};
use crate::domain::quickstarts::QuickStartDefinition;
use crate::domain::skills::AtomicSkillRef;

pub struct QuickStartContributor {
    definition: QuickStartDefinition,
}

impl QuickStartContributor {
    pub fn new(definition: QuickStartDefinition) -> Self {
        Self { definition }
    }

    pub fn contribute(
        &self,
        input: QuickStartInput,
    ) -> Result<QuickStartContribution, QuickStartContributionError> {
        let allowed = self
            .definition
            .input_fields
            .iter()
            .map(|field| field.id.as_str())
            .collect::<BTreeSet<_>>();
        let mut values = BTreeMap::new();
        for (id, value) in input.values {
            if !allowed.contains(id.as_str()) {
                return Err(QuickStartContributionError::UnknownInput);
            }
            if values.insert(id, value).is_some() {
                return Err(QuickStartContributionError::DuplicateInput);
            }
        }
        if self.definition.input_fields.iter().any(|field| {
            field.required
                && values
                    .get(&field.id)
                    .is_none_or(|value| value.trim().is_empty())
        }) {
            return Err(QuickStartContributionError::MissingRequiredInput);
        }
        let prompt = match input.edited_prompt {
            Some(prompt) if !prompt.trim().is_empty() => prompt,
            Some(_) => return Err(QuickStartContributionError::EmptyPrompt),
            None => render(&self.definition, &values),
        };
        Ok(QuickStartContribution {
            block: PromptBlock::new(PromptProvenance::QuickStart, prompt),
            atomic_skill: self.definition.atomic_skill.clone(),
            config_version: self.definition.version.clone(),
        })
    }
}

pub struct QuickStartInput {
    pub edited_prompt: Option<String>,
    pub values: Vec<(String, String)>,
}

#[derive(Debug)]
pub struct QuickStartContribution {
    pub block: PromptBlock,
    pub atomic_skill: Option<AtomicSkillRef>,
    pub config_version: String,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, thiserror::Error)]
pub enum QuickStartContributionError {
    #[error("QuickStart input is unknown")]
    UnknownInput,
    #[error("QuickStart input is duplicated")]
    DuplicateInput,
    #[error("QuickStart required input is missing")]
    MissingRequiredInput,
    #[error("QuickStart prompt is empty")]
    EmptyPrompt,
}

fn render(definition: &QuickStartDefinition, values: &BTreeMap<String, String>) -> String {
    definition
        .input_fields
        .iter()
        .fold(definition.prompt_template.clone(), |prompt, field| {
            let value = values
                .get(&field.id)
                .map(String::as_str)
                .unwrap_or_default();
            let display_value = field
                .options
                .iter()
                .find(|option| option.value == value)
                .map(|option| option.label.as_str())
                .unwrap_or(value);
            prompt.replace(&format!("{{{{{}}}}}", field.id), display_value)
        })
}

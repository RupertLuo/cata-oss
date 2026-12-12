use serde::Deserialize;

use crate::domain::quickstarts::{
    AtomicSkillSelector, QuickStartDefinition, QuickStartId, QuickStartInputField,
};
use crate::domain::skills::AtomicSkillRef;

#[derive(Debug)]
pub struct QuickStartService {
    available: Vec<QuickStartDefinition>,
    catalog: Vec<QuickStartCatalogEntry>,
    diagnostics: Vec<QuickStartDiagnostic>,
}

impl QuickStartService {
    pub fn load(configs: &[(&str, &str)], releases: &[AtomicSkillRef]) -> Self {
        let mut available = Vec::new();
        let mut catalog = Vec::new();
        let mut diagnostics = Vec::new();
        for (source, contents) in configs {
            let template = match parse_template(contents) {
                Ok(template) => template,
                Err(code) => {
                    diagnostics.push(diagnostic(source, code));
                    continue;
                }
            };
            let public = match definition(&template, None) {
                Ok(definition) => definition,
                Err(code) => {
                    diagnostics.push(diagnostic(source, code));
                    continue;
                }
            };
            match template
                .atomic_skill
                .as_ref()
                .map(|selector| bind_release(selector, releases))
                .transpose()
            {
                Ok(atomic_skill) => {
                    let bound = definition(&template, atomic_skill)
                        .expect("public definition was already validated");
                    catalog.push(QuickStartCatalogEntry::from_definition(&bound, true));
                    available.push(bound);
                }
                Err(code) => {
                    catalog.push(QuickStartCatalogEntry::from_definition(&public, false));
                    diagnostics.push(diagnostic(source, code));
                }
            }
        }
        Self {
            available,
            catalog,
            diagnostics,
        }
    }

    pub fn available(&self) -> &[QuickStartDefinition] {
        &self.available
    }

    pub fn diagnostics(&self) -> &[QuickStartDiagnostic] {
        &self.diagnostics
    }

    pub fn catalog(&self) -> &[QuickStartCatalogEntry] {
        &self.catalog
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QuickStartCatalogEntry {
    pub id: QuickStartId,
    pub version: String,
    pub label: String,
    pub description: String,
    pub prompt_template: String,
    pub input_fields: Vec<QuickStartInputField>,
    pub default_skill: Option<AtomicSkillRef>,
    pub allowed_artifact_kinds: Vec<String>,
    pub output_format: String,
    pub available: bool,
}

impl QuickStartCatalogEntry {
    fn from_definition(definition: &QuickStartDefinition, available: bool) -> Self {
        Self {
            id: definition.id.clone(),
            version: definition.version.clone(),
            label: definition.label.clone(),
            description: definition.description.clone(),
            prompt_template: definition.prompt_template.clone(),
            input_fields: definition.input_fields.clone(),
            default_skill: definition.atomic_skill.clone(),
            allowed_artifact_kinds: definition.allowed_artifact_kinds.clone(),
            output_format: definition.output_format.clone(),
            available,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QuickStartDiagnostic {
    pub source: String,
    pub code: QuickStartDiagnosticCode,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum QuickStartDiagnosticCode {
    InvalidConfiguration,
    ReleaseUnavailable,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct QuickStartTemplate {
    schema_version: u32,
    id: String,
    version: String,
    label: String,
    description: String,
    prompt_template: String,
    input_fields: Vec<QuickStartInputField>,
    atomic_skill: Option<AtomicSkillSelector>,
    allowed_artifact_kinds: Vec<String>,
    output_format: String,
}

fn parse_template(contents: &str) -> Result<QuickStartTemplate, QuickStartDiagnosticCode> {
    let template: QuickStartTemplate = serde_json::from_str(contents)
        .map_err(|_| QuickStartDiagnosticCode::InvalidConfiguration)?;
    if template.schema_version != 1 {
        return Err(QuickStartDiagnosticCode::InvalidConfiguration);
    }
    Ok(template)
}

fn definition(
    template: &QuickStartTemplate,
    atomic_skill: Option<AtomicSkillRef>,
) -> Result<QuickStartDefinition, QuickStartDiagnosticCode> {
    let definition = QuickStartDefinition {
        id: QuickStartId::new(template.id.clone())
            .map_err(|_| QuickStartDiagnosticCode::InvalidConfiguration)?,
        version: template.version.clone(),
        label: template.label.clone(),
        description: template.description.clone(),
        prompt_template: template.prompt_template.clone(),
        input_fields: template.input_fields.clone(),
        atomic_skill,
        allowed_artifact_kinds: template.allowed_artifact_kinds.clone(),
        output_format: template.output_format.clone(),
    };
    definition
        .validate()
        .map_err(|_| QuickStartDiagnosticCode::InvalidConfiguration)?;
    Ok(definition)
}

fn diagnostic(source: &str, code: QuickStartDiagnosticCode) -> QuickStartDiagnostic {
    QuickStartDiagnostic {
        source: source.to_string(),
        code,
    }
}

fn bind_release(
    selector: &AtomicSkillSelector,
    releases: &[AtomicSkillRef],
) -> Result<AtomicSkillRef, QuickStartDiagnosticCode> {
    // QuickStarts reference a skill by ID only; the active bundle owns the
    // version, so the bound version and ciphertext digest always come from
    // the release catalog.
    let matches = releases
        .iter()
        .filter(|release| release.skill_id == selector.skill_id)
        .collect::<Vec<_>>();
    match matches.as_slice() {
        [release] => Ok((*release).clone()),
        _ => Err(QuickStartDiagnosticCode::ReleaseUnavailable),
    }
}

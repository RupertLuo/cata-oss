// Boundary: PPT Pro intake validation and visible prompt projection; contains no filesystem writes
// and no hidden presentation-generation workflow.

use std::{collections::HashSet, path::Path};

use serde::{Deserialize, Serialize};

use crate::{MaterializedInput, MaterializedInputRole, SmartDesignSurface, TemplateSelection};

pub const MAX_PPT_PRO_REFERENCES: usize = 32;
pub const MAX_PPT_PRO_FILE_BYTES: u64 = 100 * 1024 * 1024;
pub const MAX_PPT_PRO_INTAKE_BYTES: u64 = 512 * 1024 * 1024;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ResolvedPptProFile {
    pub handle_id: String,
    pub blob_sha256: String,
    pub size_bytes: u64,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PptProScenario {
    InvestmentCommittee,
    IndustryCompanyResearch,
    FundraisingRoadshow,
    ManagementReport,
    Other,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PptProFocus {
    TechnicalDetails,
    CompetitiveLandscape,
    IndustryTrends,
    BusinessModel,
    Custom,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PptProPageRange {
    UpTo10,
    From10To20,
    Over20,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum PptProPagePlan {
    Adaptive,
    Range { range: PptProPageRange },
    Exact { pages: u16 },
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum PptProStartInput {
    Create {
        scenario: Option<PptProScenario>,
        other_scenario: Option<String>,
        focuses: Vec<PptProFocus>,
        custom_focus: Option<String>,
        pages: PptProPagePlan,
        template: TemplateSelection,
        reference_file_ids: Vec<String>,
        other_requirements: String,
    },
    ReviseExisting {
        source_pptx_file_id: String,
        reference_file_ids: Vec<String>,
        other_requirements: String,
    },
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ValidatedPptProIntake {
    Create {
        scenario: PptProScenario,
        other_scenario: Option<String>,
        focuses: Vec<PptProFocus>,
        custom_focus: Option<String>,
        pages: PptProPagePlan,
        template: TemplateSelection,
        reference_file_ids: Vec<String>,
        other_requirements: String,
    },
    ReviseExisting {
        source_pptx_file_id: String,
        reference_file_ids: Vec<String>,
        other_requirements: String,
    },
}

#[derive(Clone, Debug, Eq, PartialEq, thiserror::Error)]
pub enum PptProValidationError {
    #[error("application scenario is required")]
    ScenarioRequired,
    #[error("scenario details are required")]
    OtherScenarioRequired,
    #[error("custom focus details are required")]
    CustomFocusRequired,
    #[error("page count must be between 1 and 200")]
    InvalidPageCount,
    #[error("add a reference or describe the presentation")]
    MissingTaskInput,
    #[error("an original PPTX is required")]
    SourcePresentationRequired,
    #[error("file handle is invalid")]
    InvalidFileHandle,
    #[error("no more than 32 reference files are allowed")]
    TooManyReferences,
    #[error("file handles must be unique within one intake")]
    DuplicateFileHandle,
    #[error("the source presentation cannot also be a reference")]
    SourceAlsoReference,
    #[error("the same underlying file cannot be used twice in one intake")]
    DuplicateFileContent,
    #[error("an input file exceeds the 100 MiB limit")]
    FileTooLarge,
    #[error("the intake exceeds the 512 MiB aggregate limit")]
    IntakeTooLarge,
    #[error("describe the requested changes")]
    ModificationRequirementsRequired,
    #[error("template selection is invalid")]
    InvalidTemplate,
}

impl TryFrom<PptProStartInput> for ValidatedPptProIntake {
    type Error = PptProValidationError;

    fn try_from(input: PptProStartInput) -> Result<Self, Self::Error> {
        match input {
            PptProStartInput::Create {
                scenario,
                other_scenario,
                focuses,
                custom_focus,
                pages,
                template,
                reference_file_ids,
                other_requirements,
            } => {
                let scenario = scenario.ok_or(PptProValidationError::ScenarioRequired)?;
                let other_scenario = normalize_optional(other_scenario);
                if scenario == PptProScenario::Other && other_scenario.is_none() {
                    return Err(PptProValidationError::OtherScenarioRequired);
                }

                let custom_focus = normalize_optional(custom_focus);
                if focuses.contains(&PptProFocus::Custom) && custom_focus.is_none() {
                    return Err(PptProValidationError::CustomFocusRequired);
                }
                if matches!(
                    pages,
                    PptProPagePlan::Exact { pages } if !(1..=200).contains(&pages)
                ) {
                    return Err(PptProValidationError::InvalidPageCount);
                }
                if let TemplateSelection::Template { template_id } = &template
                    && !valid_template_id(template_id)
                {
                    return Err(PptProValidationError::InvalidTemplate);
                }

                let other_requirements = other_requirements.trim().to_owned();
                if reference_file_ids.iter().any(|id| !valid_file_id(id)) {
                    return Err(PptProValidationError::InvalidFileHandle);
                }
                validate_reference_handles(&reference_file_ids, None)?;
                if reference_file_ids.is_empty() && other_requirements.is_empty() {
                    return Err(PptProValidationError::MissingTaskInput);
                }

                Ok(Self::Create {
                    scenario,
                    other_scenario,
                    focuses,
                    custom_focus,
                    pages,
                    template,
                    reference_file_ids,
                    other_requirements,
                })
            }
            PptProStartInput::ReviseExisting {
                source_pptx_file_id,
                reference_file_ids,
                other_requirements,
            } => {
                if !valid_file_id(&source_pptx_file_id) {
                    return Err(PptProValidationError::SourcePresentationRequired);
                }
                if reference_file_ids.iter().any(|id| !valid_file_id(id)) {
                    return Err(PptProValidationError::InvalidFileHandle);
                }
                validate_reference_handles(
                    &reference_file_ids,
                    Some(source_pptx_file_id.as_str()),
                )?;
                let other_requirements = other_requirements.trim().to_owned();
                if other_requirements.is_empty() {
                    return Err(PptProValidationError::ModificationRequirementsRequired);
                }
                Ok(Self::ReviseExisting {
                    source_pptx_file_id,
                    reference_file_ids,
                    other_requirements,
                })
            }
        }
    }
}

fn validate_reference_handles(
    reference_file_ids: &[String],
    source_file_id: Option<&str>,
) -> Result<(), PptProValidationError> {
    if reference_file_ids.len() > MAX_PPT_PRO_REFERENCES {
        return Err(PptProValidationError::TooManyReferences);
    }
    let mut unique = HashSet::with_capacity(reference_file_ids.len());
    for file_id in reference_file_ids {
        if source_file_id == Some(file_id.as_str()) {
            return Err(PptProValidationError::SourceAlsoReference);
        }
        if !unique.insert(file_id.as_str()) {
            return Err(PptProValidationError::DuplicateFileHandle);
        }
    }
    Ok(())
}

pub fn validate_resolved_intake_files(
    source: Option<&ResolvedPptProFile>,
    references: &[ResolvedPptProFile],
) -> Result<(), PptProValidationError> {
    if references.len() > MAX_PPT_PRO_REFERENCES {
        return Err(PptProValidationError::TooManyReferences);
    }
    let mut handles = HashSet::with_capacity(references.len() + usize::from(source.is_some()));
    let mut blobs = HashSet::with_capacity(references.len() + usize::from(source.is_some()));
    let mut total = 0_u64;
    for file in source.into_iter().chain(references) {
        if file.size_bytes == 0 || file.size_bytes > MAX_PPT_PRO_FILE_BYTES {
            return Err(PptProValidationError::FileTooLarge);
        }
        if !handles.insert(file.handle_id.as_str()) {
            return Err(PptProValidationError::DuplicateFileHandle);
        }
        if !blobs.insert(file.blob_sha256.as_str()) {
            return Err(PptProValidationError::DuplicateFileContent);
        }
        total = total
            .checked_add(file.size_bytes)
            .ok_or(PptProValidationError::IntakeTooLarge)?;
        if total > MAX_PPT_PRO_INTAKE_BYTES {
            return Err(PptProValidationError::IntakeTooLarge);
        }
    }
    Ok(())
}

impl ValidatedPptProIntake {
    pub fn to_visible_prompt(&self, inputs: &[MaterializedInput]) -> String {
        match self {
            Self::Create {
                scenario,
                other_scenario,
                focuses,
                custom_focus,
                pages,
                template,
                other_requirements,
                ..
            } => {
                let mut lines = vec![
                    "PPT 任务参数（由 Workbench 根据表单生成）：".to_owned(),
                    format!(
                        "应用场景：{}",
                        scenario_label(scenario, other_scenario.as_deref())
                    ),
                    format!(
                        "突出重点：{}",
                        focus_label(focuses, custom_focus.as_deref())
                    ),
                    format!("页数：{}", page_label(pages)),
                ];

                match template {
                    TemplateSelection::SmartDesign { surface } => {
                        let surface = match surface {
                            SmartDesignSurface::Auto => "自动选择正文基调",
                            SmartDesignSurface::Light => "正文白底",
                            SmartDesignSurface::Dark => "正文深底",
                        };
                        lines.push(format!("模板：智能设计（{surface}；无固定模板）"));
                    }
                    TemplateSelection::Template { .. } => {
                        if let Some(template) = inputs
                            .iter()
                            .find(|input| input.role == MaterializedInputRole::Template)
                        {
                            lines.push(format!(
                                "模板文件：{}",
                                visible_workspace_path(&template.relative_path)
                            ));
                        }
                    }
                }

                let references = inputs
                    .iter()
                    .filter(|input| input.role == MaterializedInputRole::Reference)
                    .map(|input| visible_workspace_path(&input.relative_path))
                    .collect::<Vec<_>>();
                if references.is_empty() {
                    lines.push("参考资料：无".to_owned());
                } else {
                    lines.push(format!("参考资料：{}", references.join("、")));
                }
                if !other_requirements.is_empty() {
                    lines.push(format!("其他要求：{other_requirements}"));
                }
                lines.join("\n")
            }
            Self::ReviseExisting {
                other_requirements, ..
            } => {
                let source = inputs
                    .iter()
                    .find(|input| input.role == MaterializedInputRole::SourcePresentation)
                    .map(|input| visible_workspace_path(&input.relative_path))
                    .unwrap_or_default();
                let references = inputs
                    .iter()
                    .filter(|input| input.role == MaterializedInputRole::Reference)
                    .map(|input| visible_workspace_path(&input.relative_path))
                    .collect::<Vec<_>>();
                [
                    "PPT 修改任务参数（由 Workbench 根据表单生成）：".to_owned(),
                    "工作模式：修改现有 PPT（reviseExisting）".to_owned(),
                    format!("原始 PPT：{source}"),
                    format!(
                        "补充资料：{}",
                        if references.is_empty() {
                            "无".to_owned()
                        } else {
                            references.join("、")
                        }
                    ),
                    format!("修改要求：{other_requirements}"),
                ]
                .join("\n")
            }
        }
    }
}

fn visible_workspace_path(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

fn normalize_optional(value: Option<String>) -> Option<String> {
    value
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

fn valid_file_id(value: &str) -> bool {
    value.strip_prefix("file-").is_some_and(|digest| {
        digest.len() == 64 && digest.bytes().all(|byte| byte.is_ascii_hexdigit())
    })
}

fn valid_template_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 80
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

fn scenario_label(scenario: &PptProScenario, other: Option<&str>) -> String {
    match scenario {
        PptProScenario::InvestmentCommittee => "投委会汇报材料".to_owned(),
        PptProScenario::IndustryCompanyResearch => "行业与公司研究".to_owned(),
        PptProScenario::FundraisingRoadshow => "融资路演材料".to_owned(),
        PptProScenario::ManagementReport => "管理层汇报材料".to_owned(),
        PptProScenario::Other => format!("其他（{}）", other.unwrap_or_default()),
    }
}

fn focus_label(focuses: &[PptProFocus], custom: Option<&str>) -> String {
    if focuses.is_empty() {
        return "由 PPT 专家根据场景与资料判断".to_owned();
    }
    focuses
        .iter()
        .map(|focus| match focus {
            PptProFocus::TechnicalDetails => "技术细节".to_owned(),
            PptProFocus::CompetitiveLandscape => "竞争格局".to_owned(),
            PptProFocus::IndustryTrends => "行业趋势".to_owned(),
            PptProFocus::BusinessModel => "商业模式".to_owned(),
            PptProFocus::Custom => format!("自定义（{}）", custom.unwrap_or_default()),
        })
        .collect::<Vec<_>>()
        .join("、")
}

fn page_label(pages: &PptProPagePlan) -> String {
    match pages {
        PptProPagePlan::Adaptive => "自适应".to_owned(),
        PptProPagePlan::Range {
            range: PptProPageRange::UpTo10,
        } => "10 页以内".to_owned(),
        PptProPagePlan::Range {
            range: PptProPageRange::From10To20,
        } => "10–20 页".to_owned(),
        PptProPagePlan::Range {
            range: PptProPageRange::Over20,
        } => "20 页以上".to_owned(),
        PptProPagePlan::Exact { pages } => format!("{pages} 页"),
    }
}

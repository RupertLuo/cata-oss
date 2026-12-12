use std::collections::HashMap;

use crate::domain::placements::ThreadId;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TurnPresentation {
    pub turn_id: String,
    pub thread_id: ThreadId,
    pub profile: TurnPresentationProfile,
    pub visible_skills: Vec<TurnPresentationVisibleSkill>,
    pub selected_skills: Vec<TurnPresentationSelectedSkill>,
    pub accepted_at: i64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TurnPresentationDraft {
    pub profile: TurnPresentationProfile,
    pub visible_skills: Vec<TurnPresentationVisibleSkill>,
    pub selected_skills: Vec<TurnPresentationSelectedSkill>,
}

impl TurnPresentationDraft {
    pub(crate) fn normalized(&self) -> Result<Self, TurnPresentationError> {
        let mut visible_positions = HashMap::new();
        let mut visible_skills = Vec::new();
        for skill in &self.visible_skills {
            skill.validate()?;
            let key = (skill.id.clone(), skill.version.clone());
            if visible_positions
                .insert(key, visible_skills.len())
                .is_none()
            {
                visible_skills.push(skill.clone());
            }
        }
        let mut selected_positions: HashMap<(String, String), usize> = HashMap::new();
        let mut selected_skills: Vec<TurnPresentationSelectedSkill> = Vec::new();
        for skill in &self.selected_skills {
            skill.validate()?;
            let key = (skill.id.clone(), skill.version.clone());
            if let Some(position) = selected_positions.get(&key).copied() {
                if skill.source.precedence() > selected_skills[position].source.precedence() {
                    selected_skills[position] = skill.clone();
                }
            } else {
                selected_positions.insert(key, selected_skills.len());
                selected_skills.push(skill.clone());
            }
        }
        Ok(Self {
            profile: self.profile.clone(),
            visible_skills,
            selected_skills,
        })
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum TurnPresentationProfile {
    Default,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TurnPresentationVisibleSkill {
    pub id: String,
    pub version: String,
    pub display_name: String,
}

impl TurnPresentationVisibleSkill {
    pub fn new(
        id: impl Into<String>,
        version: impl Into<String>,
        display_name: impl Into<String>,
    ) -> Result<Self, TurnPresentationError> {
        let skill = Self {
            id: id.into(),
            version: version.into(),
            display_name: display_name.into(),
        };
        skill.validate()?;
        Ok(skill)
    }

    pub(crate) fn validate(&self) -> Result<(), TurnPresentationError> {
        validate_skill(&self.id, &self.version, &self.display_name)
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TurnPresentationSelectedSkill {
    pub id: String,
    pub version: String,
    pub display_name: String,
    pub source: TurnPresentationSkillSource,
}

impl TurnPresentationSelectedSkill {
    pub fn new(
        id: impl Into<String>,
        version: impl Into<String>,
        display_name: impl Into<String>,
        source: TurnPresentationSkillSource,
    ) -> Result<Self, TurnPresentationError> {
        let skill = Self {
            id: id.into(),
            version: version.into(),
            display_name: display_name.into(),
            source,
        };
        skill.validate()?;
        Ok(skill)
    }

    pub(crate) fn validate(&self) -> Result<(), TurnPresentationError> {
        validate_skill(&self.id, &self.version, &self.display_name)
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TurnPresentationSkillSource {
    Explicit,
    QuickStart,
    Legacy,
}

impl TurnPresentationSkillSource {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Explicit => "explicit",
            Self::QuickStart => "quickstart",
            Self::Legacy => "legacy",
        }
    }

    pub(crate) fn from_str(value: &str) -> Option<Self> {
        match value {
            "explicit" => Some(Self::Explicit),
            "expertPreferred" => Some(Self::Legacy),
            "quickstart" => Some(Self::QuickStart),
            "legacy" => Some(Self::Legacy),
            _ => None,
        }
    }

    fn precedence(self) -> u8 {
        match self {
            Self::QuickStart => 4,
            Self::Explicit => 3,
            Self::Legacy => 1,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, thiserror::Error)]
pub enum TurnPresentationError {
    #[error("{0} must not be empty")]
    EmptyField(&'static str),
    #[error("turn presentation storage is unavailable")]
    Storage,
}

fn require_value(field: &'static str, value: &str) -> Result<(), TurnPresentationError> {
    if value.trim().is_empty() {
        return Err(TurnPresentationError::EmptyField(field));
    }
    Ok(())
}

fn validate_skill(
    id: &str,
    version: &str,
    display_name: &str,
) -> Result<(), TurnPresentationError> {
    require_value("presentation skill id", id)?;
    require_value("presentation skill version", version)?;
    require_value("presentation skill display name", display_name)
}

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Eq, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
pub struct SkillReleaseRef {
    pub id: String,
    pub version: String,
}

impl SkillReleaseRef {
    pub fn new(
        id: impl Into<String>,
        version: impl Into<String>,
    ) -> Result<Self, CapabilityReferenceError> {
        Ok(Self {
            id: required("Skill id", id.into())?,
            version: required("Skill version", version.into())?,
        })
    }
}

#[derive(Clone, Debug, Eq, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
pub struct ExternalCapabilityRef {
    pub plugin_id: String,
    pub version: String,
    pub capability_root_id: String,
}

impl ExternalCapabilityRef {
    pub fn new(
        plugin_id: impl Into<String>,
        version: impl Into<String>,
        capability_root_id: impl Into<String>,
    ) -> Result<Self, CapabilityReferenceError> {
        Ok(Self {
            plugin_id: required("Plugin id", plugin_id.into())?,
            version: required("Plugin version", version.into())?,
            capability_root_id: required("capability root id", capability_root_id.into())?,
        })
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct TurnCapabilityView {
    pub allowed_skills: Vec<SkillReleaseRef>,
    pub explicit_skills: Vec<SkillReleaseRef>,
    pub external_roots: Vec<ExternalCapabilityRef>,
    pub policy_revision: String,
}

#[derive(Clone, Debug, Eq, PartialEq, thiserror::Error)]
pub enum CapabilityReferenceError {
    #[error("{0} must not be empty")]
    EmptyField(&'static str),
}

fn required(field: &'static str, value: String) -> Result<String, CapabilityReferenceError> {
    if value.trim().is_empty() {
        return Err(CapabilityReferenceError::EmptyField(field));
    }
    Ok(value)
}

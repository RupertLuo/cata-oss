use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Eq, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
pub struct AtomicSkillRef {
    pub skill_id: String,
    pub version: String,
    pub ciphertext_sha256: String,
}

impl AtomicSkillRef {
    pub fn new(
        skill_id: impl Into<String>,
        version: impl Into<String>,
        ciphertext_sha256: impl Into<String>,
    ) -> Result<Self, SkillDefinitionError> {
        let skill_id = skill_id.into();
        let version = version.into();
        let ciphertext_sha256 = ciphertext_sha256.into();
        require_value("atomic skill id", &skill_id)?;
        require_value("atomic skill version", &version)?;
        if ciphertext_sha256.len() != 64
            || !ciphertext_sha256
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit())
        {
            return Err(SkillDefinitionError::InvalidDigest);
        }
        Ok(Self {
            skill_id,
            version,
            ciphertext_sha256: ciphertext_sha256.to_ascii_lowercase(),
        })
    }
}

#[derive(Clone, Debug, Eq, PartialEq, thiserror::Error)]
pub enum SkillDefinitionError {
    #[error("{0} must not be empty")]
    EmptyField(&'static str),
    #[error("atomic skill ciphertext digest must be a 64 character hexadecimal SHA-256")]
    InvalidDigest,
}

fn require_value(field: &'static str, value: &str) -> Result<(), SkillDefinitionError> {
    if value.trim().is_empty() {
        return Err(SkillDefinitionError::EmptyField(field));
    }
    Ok(())
}

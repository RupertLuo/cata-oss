use serde::Deserialize;
use serde::Serialize;

use crate::PrivateSkillError;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct PublicSkillMetadata {
    pub name: String,
    pub description: String,
    pub short_description: Option<String>,
}

impl PublicSkillMetadata {
    pub fn parse(skill_md: &str) -> Result<(Self, String), PrivateSkillError> {
        let normalized = skill_md.replace("\r\n", "\n");
        if normalized.contains('\r') {
            return Err(PrivateSkillError::PublicMetadata(
                "unsupported carriage return in SKILL.md".to_string(),
            ));
        }

        let document = normalized.strip_prefix("---\n").ok_or_else(|| {
            PrivateSkillError::PublicMetadata(
                "SKILL.md must start with YAML frontmatter".to_string(),
            )
        })?;
        let (frontmatter, body) = document.split_once("\n---\n").ok_or_else(|| {
            PrivateSkillError::PublicMetadata(
                "SKILL.md frontmatter has no closing delimiter".to_string(),
            )
        })?;
        let parsed: Frontmatter = serde_yaml::from_str(frontmatter).map_err(|error| {
            PrivateSkillError::PublicMetadata(format!("frontmatter does not match D0: {error}"))
        })?;

        require_non_empty("name", &parsed.name)?;
        require_non_empty("description", &parsed.description)?;
        if let Some(short_description) = parsed
            .metadata
            .as_ref()
            .and_then(|metadata| metadata.short_description.as_deref())
        {
            require_non_empty("metadata.short-description", short_description)?;
        }

        Ok((
            Self {
                name: parsed.name,
                description: parsed.description,
                short_description: parsed
                    .metadata
                    .and_then(|metadata| metadata.short_description),
            },
            body.strip_prefix('\n').unwrap_or(body).to_string(),
        ))
    }
}

fn require_non_empty(field: &str, value: &str) -> Result<(), PrivateSkillError> {
    if value.trim().is_empty() {
        return Err(PrivateSkillError::PublicMetadata(format!(
            "{field} must not be empty"
        )));
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Frontmatter {
    name: String,
    description: String,
    metadata: Option<FrontmatterMetadata>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FrontmatterMetadata {
    #[serde(rename = "short-description")]
    short_description: Option<String>,
}

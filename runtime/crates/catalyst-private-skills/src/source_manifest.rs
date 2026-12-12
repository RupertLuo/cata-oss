use std::collections::BTreeSet;
use std::fs;
use std::path::Component;
use std::path::Path;

use serde::Deserialize;
use serde::Deserializer;
use serde::Serialize;
use serde::de::Error as _;

use crate::PrivateSkillError;

const MANIFEST_FILE: &str = "catalyst-skill.toml";

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct PrivateSkillManifest {
    pub schema_version: u32,
    pub skill_id: String,
    pub version: String,
    pub required_capability: String,
    #[serde(default, deserialize_with = "deserialize_dependencies")]
    pub dependencies: BTreeSet<String>,
    #[serde(default)]
    pub runtime: RuntimeManifest,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct RuntimeManifest {
    #[serde(default)]
    pub files: Vec<String>,
}

impl PrivateSkillManifest {
    pub fn load(skill_root: &Path) -> Result<Self, PrivateSkillError> {
        let manifest_path = skill_root.join(MANIFEST_FILE);
        let contents = fs::read_to_string(&manifest_path).map_err(|source| {
            PrivateSkillError::io("read private Skill manifest", manifest_path.clone(), source)
        })?;
        let manifest = Self::parse_embedded(&contents)?;
        manifest.validate(skill_root)?;
        Ok(manifest)
    }

    pub(crate) fn parse_embedded(contents: &str) -> Result<Self, PrivateSkillError> {
        let manifest: Self = toml::from_str(contents).map_err(|error| {
            PrivateSkillError::Manifest(format!("{MANIFEST_FILE} does not match schema: {error}"))
        })?;
        manifest.validate_declarations()?;
        Ok(manifest)
    }

    pub(crate) fn validate(&self, skill_root: &Path) -> Result<(), PrivateSkillError> {
        self.validate_declarations()?;

        let canonical_root = skill_root.canonicalize().map_err(|source| {
            PrivateSkillError::io(
                "resolve private Skill root",
                skill_root.to_path_buf(),
                source,
            )
        })?;
        if !canonical_root.is_dir() {
            return Err(PrivateSkillError::Manifest(
                "Skill root must be a directory".to_string(),
            ));
        }

        for file in &self.runtime.files {
            validate_runtime_file(&canonical_root, file)?;
        }
        Ok(())
    }

    fn validate_declarations(&self) -> Result<(), PrivateSkillError> {
        if self.schema_version != 2 {
            return Err(PrivateSkillError::Manifest(
                "schema_version must be 2".to_string(),
            ));
        }
        validate_identifier("skill_id", &self.skill_id, false)?;
        semver::Version::parse(&self.version).map_err(|_| {
            PrivateSkillError::Manifest("version must be valid semantic versioning".to_string())
        })?;
        validate_identifier("required_capability", &self.required_capability, true)?;
        for dependency in &self.dependencies {
            validate_identifier("dependency", dependency, false)?;
            if dependency == &self.skill_id {
                return Err(PrivateSkillError::Manifest(format!(
                    "Skill `{}` must not depend on itself",
                    self.skill_id
                )));
            }
        }

        for file in &self.runtime.files {
            validate_relative_path(file)?;
        }
        Ok(())
    }
}

fn deserialize_dependencies<'de, D>(deserializer: D) -> Result<BTreeSet<String>, D::Error>
where
    D: Deserializer<'de>,
{
    let dependencies = Vec::<String>::deserialize(deserializer)?;
    let mut unique = BTreeSet::new();
    for dependency in dependencies {
        if !unique.insert(dependency.clone()) {
            return Err(D::Error::custom(format!(
                "duplicate dependency `{dependency}`"
            )));
        }
    }
    Ok(unique)
}

fn require_non_empty(field: &str, value: &str) -> Result<(), PrivateSkillError> {
    if value.trim().is_empty() {
        return Err(PrivateSkillError::Manifest(format!(
            "{field} must not be empty"
        )));
    }
    Ok(())
}

fn validate_identifier(
    field: &str,
    value: &str,
    allow_colon: bool,
) -> Result<(), PrivateSkillError> {
    require_non_empty(field, value)?;
    if value == "."
        || value == ".."
        || !value.bytes().all(|byte| {
            byte.is_ascii_alphanumeric()
                || matches!(byte, b'-' | b'_' | b'.')
                || (allow_colon && byte == b':')
        })
    {
        return Err(PrivateSkillError::Manifest(format!(
            "{field} contains unsupported characters"
        )));
    }
    Ok(())
}

fn validate_runtime_file(root: &Path, declared: &str) -> Result<(), PrivateSkillError> {
    let relative = validate_relative_path(declared)?;
    let mut candidate = root.to_path_buf();
    for component in relative.components() {
        let Component::Normal(part) = component else {
            unreachable!("relative path was validated before traversal")
        };
        candidate.push(part);
        let metadata = fs::symlink_metadata(&candidate).map_err(|source| {
            PrivateSkillError::io("inspect declared runtime file", candidate.clone(), source)
        })?;
        if metadata.file_type().is_symlink() {
            return Err(PrivateSkillError::InvalidPath {
                path: declared.to_string(),
                reason: "symbolic links are not allowed",
            });
        }
    }

    let canonical = candidate.canonicalize().map_err(|source| {
        PrivateSkillError::io("resolve declared runtime file", candidate.clone(), source)
    })?;
    if !canonical.starts_with(root) {
        return Err(PrivateSkillError::InvalidPath {
            path: declared.to_string(),
            reason: "path resolves outside the Skill root",
        });
    }
    if !canonical.is_file() {
        return Err(PrivateSkillError::InvalidPath {
            path: declared.to_string(),
            reason: "runtime path must name a file",
        });
    }
    Ok(())
}

pub(crate) fn validate_relative_path(declared: &str) -> Result<&Path, PrivateSkillError> {
    if declared.is_empty() || declared.contains('\\') {
        return Err(PrivateSkillError::InvalidPath {
            path: declared.to_string(),
            reason: "path must use non-empty slash-normalized relative syntax",
        });
    }
    let path = Path::new(declared);
    if path.is_absolute()
        || path
            .components()
            .any(|component| !matches!(component, Component::Normal(_)))
    {
        return Err(PrivateSkillError::InvalidPath {
            path: declared.to_string(),
            reason: "absolute, prefixed, current-directory, and parent paths are not allowed",
        });
    }
    Ok(path)
}

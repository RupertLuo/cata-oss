use semver::BuildMetadata;
use semver::Version;

use crate::PrivateSkillError;

pub fn release_scoped_version(
    source: &str,
    release_sequence: u64,
) -> Result<String, PrivateSkillError> {
    if release_sequence == 0 {
        return Err(PrivateSkillError::Manifest(
            "release sequence must be greater than zero".to_string(),
        ));
    }
    let mut version = Version::parse(source).map_err(|_| {
        PrivateSkillError::Manifest("version must be valid semantic versioning".to_string())
    })?;
    let build = if version.build.is_empty() {
        format!("release.{release_sequence}")
    } else {
        format!("{}.release.{release_sequence}", version.build)
    };
    version.build = BuildMetadata::new(&build).map_err(|_| {
        PrivateSkillError::Manifest("release-scoped version is invalid".to_string())
    })?;
    Ok(version.to_string())
}

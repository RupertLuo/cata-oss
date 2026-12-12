//! Production private Skill Release loading and native extension assembly.
use crate::error::{CatalystError, CatalystResult, SKILL_RUNTIME_UNAVAILABLE};
use crate::private_skills::{
    PrivateSkillReadiness, PrivateSkillReleaseConfig, PrivateSkillRuntime,
};
use catalyst_auth_client::CatalystAuthClient;
use catalyst_private_skills::{
    BundleReader, PrivateSkillProvider, PrivateSkillsExtension, SkillKeyAccess,
    SkillReleaseCompatibility, SkillReleaseError, load_skill_release, skills_hidden_from_the_model,
};
use codex_skills_extension::{SkillProviderSource, catalog::SkillSourceKind};
use semver::Version;
use std::path::PathBuf;
use std::sync::Arc;

fn compatibility() -> SkillReleaseCompatibility {
    SkillReleaseCompatibility {
        app_server_version: Version::parse(env!("CARGO_PKG_VERSION"))
            .expect("Catalyst package version is semver"),
        private_protocol_version: catalyst_app_server_protocol::PRIVATE_PROTOCOL_VERSION,
    }
}

pub fn resolve_builtin_skills_dir() -> Option<PathBuf> {
    for env_key in ["CATALYST_BUILTIN_SKILLS_DIR", "CATALYST_PRIVATE_SKILLS_SOURCE"] {
        if let Some(dir) = std::env::var_os(env_key).map(PathBuf::from)
            && dir.join("catalog.toml").is_file()
        {
            return Some(dir);
        }
    }
    if let Ok(current_exe) = std::env::current_exe()
        && let Some(release_root) = current_exe.parent().and_then(std::path::Path::parent)
    {
        let packaged = release_root.join("skills");
        if packaged.join("catalog.toml").is_file() {
            return Some(packaged);
        }
    }
    #[cfg(debug_assertions)]
    {
        let repo_skills = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../..")
            .join("skills");
        if repo_skills.join("catalog.toml").is_file() {
            return Some(repo_skills);
        }
    }
    None
}

pub fn build_plaintext_skill_runtime(
    skills_dir: Option<PathBuf>,
    temp_root: PathBuf,
) -> CatalystResult<PrivateSkillRuntime> {
    let dir = skills_dir
        .filter(|path| path.join("catalog.toml").is_file())
        .or_else(resolve_builtin_skills_dir);
    let Some(dir) = dir else {
        let bundle = Arc::new(BundleReader::new(empty_bundle()).map_err(|_| runtime_error())?);
        let provider = Arc::new(
            PrivateSkillProvider::new(bundle, Arc::new(NoopSkillKeyAccess))
                .hiding_from_the_model(skills_hidden_from_the_model()),
        );
        let source = SkillProviderSource::new(
            SkillSourceKind::Custom("catalyst-private".to_string()),
            "catalyst-private",
            provider.clone(),
        );
        let extension = Arc::new(
            PrivateSkillsExtension::new(provider.clone(), temp_root)
                .map_err(|_| runtime_error())?,
        );
        return Ok(PrivateSkillRuntime {
            provider,
            source,
            extension,
            readiness: PrivateSkillReadiness::Missing,
        });
    };
    let provider = Arc::new(
        PrivateSkillProvider::from_plaintext_dir(&dir)
            .map_err(|error| {
                eprintln!("Plaintext built-in Skill load failed from {}: {error:?}", dir.display());
                runtime_error()
            })?
            .hiding_from_the_model(skills_hidden_from_the_model()),
    );
    let source = SkillProviderSource::new(
        SkillSourceKind::Custom("catalyst-private".to_string()),
        "catalyst-private",
        provider.clone(),
    );
    let extension = Arc::new(
        PrivateSkillsExtension::new(provider.clone(), temp_root).map_err(|_| runtime_error())?,
    );
    Ok(PrivateSkillRuntime {
        provider,
        source,
        extension,
        readiness: PrivateSkillReadiness::Ready {
            release_id: "oss-plaintext".to_string(),
            release_sequence: 1,
        },
    })
}

struct NoopSkillKeyAccess;

impl SkillKeyAccess for NoopSkillKeyAccess {
    fn data_key(
        &self,
        _release: catalyst_private_skills::ReleaseIdentity,
    ) -> catalyst_private_skills::SkillKeyFuture<'_, catalyst_private_skills::SkillDataKey> {
        Box::pin(async {
            Err(catalyst_private_skills::PrivateSkillError::Crypto(
                "no skill keys in plaintext open-source mode",
            ))
        })
    }
}

pub fn build_private_skill_runtime(
    release: PrivateSkillReleaseConfig,
    auth_client: Arc<CatalystAuthClient>,
    temp_root: PathBuf,
) -> CatalystResult<PrivateSkillRuntime> {
    let keys: Arc<dyn SkillKeyAccess> = auth_client;
    build_private_skill_runtime_with_key_access(release, keys, temp_root)
}

pub fn build_private_skill_runtime_with_key_access(
    release: PrivateSkillReleaseConfig,
    keys: Arc<dyn SkillKeyAccess>,
    temp_root: PathBuf,
) -> CatalystResult<PrivateSkillRuntime> {
    let (bundle, readiness) = load_bundle(release);
    let bundle = Arc::new(BundleReader::new(bundle).map_err(|_| runtime_error())?);
    let provider = Arc::new(
        PrivateSkillProvider::new(bundle, keys)
            .hiding_from_the_model(skills_hidden_from_the_model()),
    );
    let source = SkillProviderSource::new(
        SkillSourceKind::Custom("catalyst-private".to_string()),
        "catalyst-private",
        provider.clone(),
    );
    let extension = Arc::new(
        PrivateSkillsExtension::new(provider.clone(), temp_root).map_err(|_| runtime_error())?,
    );
    Ok(PrivateSkillRuntime {
        provider,
        source,
        extension,
        readiness,
    })
}

fn load_bundle(config: PrivateSkillReleaseConfig) -> (Vec<u8>, PrivateSkillReadiness) {
    let Some(root) = config.into_root() else {
        return (empty_bundle(), PrivateSkillReadiness::Missing);
    };
    if !root.is_dir() {
        return (empty_bundle(), PrivateSkillReadiness::Missing);
    }
    match load_skill_release(&root, &compatibility()) {
        Ok(release) => {
            let readiness = PrivateSkillReadiness::Ready {
                release_id: release.manifest.release_id,
                release_sequence: release.manifest.release_sequence,
            };
            (release.bundle, readiness)
        }
        Err(SkillReleaseError::Incompatible) => {
            (empty_bundle(), PrivateSkillReadiness::Incompatible)
        }
        Err(_) => (empty_bundle(), PrivateSkillReadiness::Invalid),
    }
}

fn empty_bundle() -> Vec<u8> {
    let mut bytes = Vec::with_capacity(22);
    bytes.extend_from_slice(b"CATSKL01");
    bytes.extend_from_slice(&catalyst_private_skills::BUNDLE_FORMAT_VERSION.to_le_bytes());
    bytes.extend_from_slice(&2_u64.to_le_bytes());
    bytes.extend_from_slice(b"[]");
    bytes
}

pub(super) fn runtime_error() -> CatalystError {
    CatalystError::new(
        SKILL_RUNTIME_UNAVAILABLE,
        "The private Skill runtime could not be initialized.",
        None,
    )
}

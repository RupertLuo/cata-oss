//! Shared private Skill Runtime value types and legacy assembly exports.
//! New composition code should import bootstrap/private_skill_runtime directly.
use catalyst_private_skills::{PrivateSkillProvider, PrivateSkillsExtension};
use codex_skills_extension::SkillProviderSource;
use std::path::PathBuf;
use std::sync::Arc;

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum PrivateSkillReadiness {
    Ready {
        release_id: String,
        release_sequence: u64,
    },
    Missing,
    Invalid,
    Incompatible,
    RollbackRejected,
    AuthorizationUnavailable,
}

/// Where an installed private Skill release lives.
///
/// There is nothing else to configure: a release is no longer verified against
/// an embedded signing key, because a tampered bundle cannot be used regardless
/// (see [`catalyst_private_skills::load_skill_release`]). Which release to
/// install, and the integrity of the download, are decided by the launcher's
/// release lock before the App Server ever sees this directory.
#[derive(Clone, Debug)]
pub struct PrivateSkillReleaseConfig {
    root: Option<PathBuf>,
}

impl PrivateSkillReleaseConfig {
    pub fn new(root: Option<PathBuf>) -> Self {
        Self { root }
    }

    pub fn production(root: Option<PathBuf>) -> Self {
        Self::new(root)
    }

    pub(crate) fn into_root(self) -> Option<PathBuf> {
        self.root
    }
}

#[derive(Debug)]
pub struct PrivateSkillRuntime {
    pub provider: Arc<PrivateSkillProvider>,
    pub source: SkillProviderSource,
    pub extension: Arc<PrivateSkillsExtension>,
    pub readiness: PrivateSkillReadiness,
}

#[cfg(debug_assertions)]
pub use crate::bootstrap::private_skill_development::{
    DevelopmentPrivateSkillAuthorization, build_private_skill_runtime_from_source,
    load_development_private_skill_authorization, pack_or_load_source_bundle, prewarm_source_cache,
};
pub use crate::bootstrap::private_skill_runtime::{
    build_private_skill_runtime, build_private_skill_runtime_with_key_access,
};

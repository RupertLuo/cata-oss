use crate::{BundleEntry, ReleaseIdentity};

#[derive(Clone, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub(crate) struct ReleaseKey {
    skill_id: String,
    version: String,
    ciphertext_sha256: String,
}

impl From<&BundleEntry> for ReleaseKey {
    fn from(entry: &BundleEntry) -> Self {
        Self {
            skill_id: entry.skill_id.clone(),
            version: entry.version.clone(),
            ciphertext_sha256: entry.ciphertext_sha256.clone(),
        }
    }
}

impl From<&ReleaseIdentity> for ReleaseKey {
    fn from(release: &ReleaseIdentity) -> Self {
        Self {
            skill_id: release.skill_id.clone(),
            version: release.version.clone(),
            ciphertext_sha256: release.ciphertext_sha256.clone(),
        }
    }
}

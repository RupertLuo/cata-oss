//! Private Skill authorization, session leases and decrypted package access.
//! Native Codex trait adaptation lives in codex_adapter.
mod codex_adapter;

use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::collections::VecDeque;
use std::sync::Arc;

use codex_skills_extension::catalog::SkillAuthority;
use codex_skills_extension::catalog::SkillPackageId;
use codex_skills_extension::catalog::SkillProviderError;
use codex_skills_extension::catalog::SkillSourceKind;

use crate::BundleEntry;
use crate::BundlePackageKind;
use crate::BundleReader;
use crate::PrivateSkillError;
use crate::PublicSkillMetadata;
use crate::ReleaseIdentity;
use crate::SkillDataKey;
use crate::SkillKeyAccess;
use crate::SkillKeyFuture;
use crate::bundle_reader::DecryptedPackage;
use crate::bundle_reader::main_resource_uri;
use crate::memory_cache::PrivateSkillMemoryCache;
use crate::memory_cache::{
    CacheEpoch, PrivateSkillCacheClearReason, PrivateSkillCacheConfig, PrivateSkillCacheStats,
};
use crate::package_handle::{ParsedPrivateHandle, parse_private_handle};
use crate::plaintext::PlaintextSkillStore;
use crate::release_key::ReleaseKey;
use crate::session::{OperationLease, SessionCleanup, SessionCoordinator};

struct UnusedKeyAccess;

impl SkillKeyAccess for UnusedKeyAccess {
    fn data_key(&self, _release: ReleaseIdentity) -> SkillKeyFuture<'_, crate::SkillDataKey> {
        Box::pin(async { Err(PrivateSkillError::Crypto("plaintext mode does not use data keys")) })
    }
}

fn empty_bundle_reader() -> Arc<BundleReader> {
    let mut bytes = Vec::with_capacity(22);
    bytes.extend_from_slice(crate::BUNDLE_MAGIC);
    bytes.extend_from_slice(&crate::BUNDLE_FORMAT_VERSION.to_le_bytes());
    bytes.extend_from_slice(&2_u64.to_le_bytes());
    bytes.extend_from_slice(b"[]");
    Arc::new(BundleReader::new(bytes).expect("empty bundle is valid"))
}

const AUTHORITY_KIND: &str = "catalyst-private";
const AUTHORITY_ID: &str = AUTHORITY_KIND;
const UNKNOWN_PACKAGE_GUIDANCE: &str = "The private Skill package handle is unknown. Call skills.list again and pass its versionless package field back unchanged (for example private/documents); never append a release version or derive package from main_resource.";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PrivateSkillCleanupError;

pub struct PrivateSkillProvider {
    bundle: Arc<BundleReader>,
    plaintext: Option<Arc<PlaintextSkillStore>>,
    keys: Arc<dyn SkillKeyAccess>,
    cache: PrivateSkillMemoryCache,
    session: Arc<SessionCoordinator>,
    /// Skills the model is not shown, from the catalog's exposure column.
    ///
    /// They stay readable and selectable — the surface that owns one pins it by id, and a pinned
    /// Skill is injected whether or not it was listed. Hiding it only stops the model from
    /// reaching for it in an ordinary chat.
    hidden_from_the_model: BTreeSet<String>,
}

impl std::fmt::Debug for PrivateSkillProvider {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("PrivateSkillProvider")
            .field("release_count", &self.entries().len())
            .field("plaintext", &self.plaintext.is_some())
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PrivateSkillReleaseMetadata {
    pub identity: ReleaseIdentity,
    pub public: PublicSkillMetadata,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PrivateSkillResourceMetadata {
    pub name: String,
    pub main_resource: String,
}

pub(crate) struct AuthorizedDecryptedPackage {
    package: Arc<DecryptedPackage>,
}

impl AuthorizedDecryptedPackage {
    pub(crate) fn package(&self) -> &DecryptedPackage {
        &self.package
    }
}

impl PrivateSkillProvider {
    pub fn from_plaintext_dir(skills_dir: &std::path::Path) -> Result<Self, PrivateSkillError> {
        let store = Arc::new(PlaintextSkillStore::load(skills_dir)?);
        let capabilities: BTreeSet<String> = store
            .entries()
            .iter()
            .map(|entry| entry.required_capability.clone())
            .collect();
        let provider = Self {
            bundle: empty_bundle_reader(),
            plaintext: Some(store),
            keys: Arc::new(UnusedKeyAccess),
            cache: PrivateSkillMemoryCache::new(PrivateSkillCacheConfig::default()),
            session: Arc::new(SessionCoordinator::new()),
            hidden_from_the_model: BTreeSet::new(),
        };
        let _ = provider.initialize_entitlements(capabilities);
        Ok(provider)
    }

    pub fn new(bundle: Arc<BundleReader>, keys: Arc<dyn SkillKeyAccess>) -> Self {
        Self::with_cache_config(bundle, keys, PrivateSkillCacheConfig::default())
    }

    pub fn with_cache_config(
        bundle: Arc<BundleReader>,
        keys: Arc<dyn SkillKeyAccess>,
        config: PrivateSkillCacheConfig,
    ) -> Self {
        Self {
            bundle,
            plaintext: None,
            keys,
            cache: PrivateSkillMemoryCache::new(config),
            session: Arc::new(SessionCoordinator::new()),
            hidden_from_the_model: BTreeSet::new(),
        }
    }

    pub(crate) fn is_plaintext(&self) -> bool {
        self.plaintext.is_some()
    }

    pub(crate) fn entries(&self) -> &[BundleEntry] {
        match &self.plaintext {
            Some(store) => store.entries(),
            None => self.bundle.entries(),
        }
    }

    pub(crate) fn entry_for_runtime_package(&self, package: &str) -> Option<&BundleEntry> {
        match &self.plaintext {
            Some(store) => store.entry_for_runtime_package(package),
            None => self.bundle.entry_for_runtime_package(package),
        }
    }

    pub(crate) fn plaintext_skill_dir(&self, package: &str) -> Option<std::path::PathBuf> {
        let store = self.plaintext.as_ref()?;
        let entry = store.entry_for_runtime_package(package)?;
        store.skill_dir(&entry.skill_id).map(std::path::Path::to_path_buf)
    }

    /// Keep these Skills out of the model's list while leaving them readable and selectable.
    pub fn hiding_from_the_model(mut self, skill_ids: BTreeSet<String>) -> Self {
        self.hidden_from_the_model = skill_ids;
        self
    }

    pub fn cache_stats(&self) -> PrivateSkillCacheStats {
        self.cache.stats()
    }

    pub fn initialize_entitlements(
        &self,
        capabilities: BTreeSet<String>,
    ) -> Result<(), SkillProviderError> {
        self.session
            .initialize(capabilities, self.cache.epoch())
            .map_err(|_| {
                coded(
                    "private_skill_session_already_initialized",
                    "Private Skill entitlements are immutable while the session is open.",
                )
            })
    }

    pub fn clear_session(
        &self,
        _reason: PrivateSkillCacheClearReason,
    ) -> Result<(), PrivateSkillCleanupError> {
        self.session
            .close_and_wait(|| {}, || self.cache.clear())
            .map_err(|_| PrivateSkillCleanupError)
    }

    pub fn clear_memory_cache(
        &self,
        reason: PrivateSkillCacheClearReason,
    ) -> Result<(), PrivateSkillCleanupError> {
        self.clear_session(reason)
    }

    pub fn retry_cleanup(&self) -> Result<(), PrivateSkillCleanupError> {
        self.session
            .retry_cleanup()
            .map_err(|_| PrivateSkillCleanupError)
    }

    pub fn entitlement_snapshot(&self) -> Option<BTreeSet<String>> {
        self.session
            .snapshot()
            .ok()
            .map(|(capabilities, _)| (*capabilities).clone())
    }

    pub(crate) fn acquire_operation(&self) -> Result<OperationLease, SkillProviderError> {
        self.session
            .acquire()
            .map_err(|_| authorization_unavailable())
    }

    pub(crate) fn register_session_cleanup(
        &self,
        cleanup: Arc<dyn SessionCleanup>,
    ) -> Result<(), SkillProviderError> {
        self.session
            .register_cleanup(cleanup)
            .map_err(|_| authorization_unavailable())
    }

    pub(crate) fn bundle(&self) -> &BundleReader {
        &self.bundle
    }

    pub fn release_catalog(&self) -> Vec<PrivateSkillReleaseMetadata> {
        self.entries()
            .iter()
            .map(|entry| PrivateSkillReleaseMetadata {
                identity: ReleaseIdentity {
                    skill_id: entry.skill_id.clone(),
                    version: entry.version.clone(),
                    ciphertext_sha256: entry.ciphertext_sha256.clone(),
                },
                public: entry.public.clone(),
            })
            .collect()
    }

    pub fn release_main_resource(
        &self,
        release: &ReleaseIdentity,
    ) -> Option<PrivateSkillResourceMetadata> {
        self.entries()
            .iter()
            .find(|entry| {
                entry.skill_id == release.skill_id
                    && entry.version == release.version
                    && entry.ciphertext_sha256 == release.ciphertext_sha256
            })
            .map(|entry| PrivateSkillResourceMetadata {
                name: entry.public.name.clone(),
                main_resource: main_resource_uri(entry),
            })
    }

    pub async fn authorize_releases(
        &self,
        requested: &[ReleaseIdentity],
    ) -> Result<Vec<ReleaseIdentity>, SkillProviderError> {
        let lease = self.acquire_operation()?;
        let available_skills = self.available_skill_ids(lease.capabilities());
        let mut authorized = Vec::new();
        for release in requested {
            let Some(entry) = self.entries().iter().find(|entry| {
                entry.skill_id == release.skill_id
                    && entry.version == release.version
                    && entry.ciphertext_sha256 == release.ciphertext_sha256
            }) else {
                continue;
            };
            if !lease.capabilities().contains(&entry.required_capability) {
                continue;
            }
            if !self.dependencies_available(entry, &available_skills) {
                continue;
            }
            authorized.push(release.clone());
        }
        self.ensure_lease_current(&lease)?;
        Ok(authorized)
    }

    pub async fn prewarm_releases(
        &self,
        requested: &[ReleaseIdentity],
    ) -> Result<Vec<ReleaseIdentity>, SkillProviderError> {
        let lease = self.acquire_operation()?;
        let available_skills = self.available_skill_ids(lease.capabilities());
        let entries = requested
            .iter()
            .map(|release| {
                self.entries()
                    .iter()
                    .find(|entry| {
                        entry.skill_id == release.skill_id
                            && entry.version == release.version
                            && entry.ciphertext_sha256 == release.ciphertext_sha256
                    })
                    .cloned()
                    .ok_or_else(|| unavailable("private Skill authorization is unavailable"))
            })
            .collect::<Result<Vec<_>, _>>()?;
        if entries
            .iter()
            .any(|entry| !lease.capabilities().contains(&entry.required_capability))
        {
            return Err(unavailable("private Skill authorization is unavailable"));
        }
        if entries
            .iter()
            .any(|entry| !self.dependencies_available(entry, &available_skills))
        {
            return Err(dependency_unavailable());
        }
        if self.plaintext.is_none() {
            for entry in &entries {
                self.cached_package(entry, lease.epoch()).await?;
            }
        }
        self.ensure_lease_current(&lease)?;
        Ok(requested.to_vec())
    }

    pub async fn read_release_main_prompt(
        &self,
        release: &ReleaseIdentity,
    ) -> Result<String, SkillProviderError> {
        let lease = self.acquire_operation()?;
        let available_skills = self.available_skill_ids(lease.capabilities());
        let entry = self
            .entries()
            .iter()
            .find(|entry| {
                entry.skill_id == release.skill_id
                    && entry.version == release.version
                    && entry.ciphertext_sha256 == release.ciphertext_sha256
            })
            .cloned()
            .ok_or_else(|| unavailable("private Skill release is unavailable"))?;
        if !lease.capabilities().contains(&entry.required_capability) {
            return Err(unavailable("private Skill release is unavailable"));
        }
        if !self.dependencies_available(&entry, &available_skills) {
            return Err(dependency_unavailable());
        }
        let contents = if let Some(store) = &self.plaintext {
            store
                .read_resource(&entry, &main_resource_uri(&entry))
                .map_err(|_| unavailable("private Skill resource is unavailable"))?
        } else {
            let package = self.cached_package(&entry, lease.epoch()).await?;
            self.bundle
                .read_decrypted_resource(&entry, &package, &main_resource_uri(&entry))
                .map_err(|_| unavailable("private Skill resource is unavailable"))?
        };
        self.ensure_lease_current(&lease)?;
        Ok(contents)
    }

    async fn authorized_entry(
        &self,
        authority: &SkillAuthority,
        package: &SkillPackageId,
        lease: &OperationLease,
    ) -> Result<BundleEntry, SkillProviderError> {
        validate_authority(authority)?;
        let skill_id = match parse_private_handle(&package.0) {
            ParsedPrivateHandle::Stable(skill_id) => skill_id,
            ParsedPrivateHandle::Legacy => {
                return Err(coded(
                    "private_skill_handle_legacy",
                    "The private Skill handle is from the retired turn-scoped format; call skills.list again.",
                ));
            }
            ParsedPrivateHandle::Invalid => {
                return Err(coded(
                    "private_skill_package_unknown",
                    UNKNOWN_PACKAGE_GUIDANCE,
                ));
            }
        };
        let entry = self
            .entries()
            .iter()
            .find(|entry| entry.skill_id == skill_id)
            .cloned()
            .ok_or_else(|| coded("private_skill_package_unknown", UNKNOWN_PACKAGE_GUIDANCE))?;
        if entry.package_kind != BundlePackageKind::Skill {
            return Err(coded(
                "private_skill_package_unknown",
                UNKNOWN_PACKAGE_GUIDANCE,
            ));
        }
        if !lease.capabilities().contains(&entry.required_capability) {
            return Err(coded(
                "private_skill_not_entitled",
                "The private Skill is not included in this App Server session.",
            ));
        }
        let available_skills = self.available_skill_ids(lease.capabilities());
        if !self.dependencies_available(&entry, &available_skills) {
            return Err(dependency_unavailable());
        }
        Ok(entry)
    }

    fn available_skill_ids(&self, capabilities: &BTreeSet<String>) -> BTreeSet<String> {
        let skills = self
            .entries()
            .iter()
            .filter(|entry| entry.package_kind == BundlePackageKind::Skill)
            .map(|entry| (entry.skill_id.as_str(), entry))
            .collect::<BTreeMap<_, _>>();
        let mut available = skills
            .values()
            .filter(|entry| capabilities.contains(&entry.required_capability))
            .map(|entry| entry.skill_id.clone())
            .collect::<BTreeSet<_>>();
        let mut dependents = BTreeMap::<&str, Vec<&str>>::new();
        let mut unavailable = skills
            .values()
            .filter(|entry| !available.contains(&entry.skill_id))
            .map(|entry| entry.skill_id.as_str())
            .collect::<VecDeque<_>>();

        for entry in skills.values() {
            for dependency in &entry.dependencies {
                dependents
                    .entry(dependency.as_str())
                    .or_default()
                    .push(entry.skill_id.as_str());
                if !skills.contains_key(dependency.as_str()) && available.remove(&entry.skill_id) {
                    unavailable.push_back(entry.skill_id.as_str());
                }
            }
        }

        while let Some(dependency) = unavailable.pop_front() {
            for dependent in dependents.get(dependency).into_iter().flatten() {
                if available.remove(*dependent) {
                    unavailable.push_back(dependent);
                }
            }
        }
        available
    }

    fn dependencies_available(
        &self,
        entry: &BundleEntry,
        available_skills: &BTreeSet<String>,
    ) -> bool {
        entry
            .dependencies
            .iter()
            .all(|dependency| available_skills.contains(dependency))
    }

    fn ensure_epoch(&self, epoch: CacheEpoch) -> Result<(), SkillProviderError> {
        self.cache
            .ensure_epoch(epoch)
            .map_err(|_| authorization_unavailable())
    }

    fn ensure_lease_current(&self, lease: &OperationLease) -> Result<(), SkillProviderError> {
        self.ensure_epoch(lease.epoch())?;
        if lease.is_closing() {
            return Err(authorization_unavailable());
        }
        Ok(())
    }

    async fn data_key(
        &self,
        entry: &BundleEntry,
        epoch: CacheEpoch,
    ) -> Result<Arc<SkillDataKey>, SkillProviderError> {
        let release = ReleaseKey::from(entry);
        if let Some(key) = self
            .cache
            .key(&release, epoch)
            .map_err(|_| authorization_unavailable())?
        {
            return Ok(key);
        }
        let _fill = self
            .cache
            .key_fill(&release, epoch)
            .await
            .map_err(|_| authorization_unavailable())?;
        if let Some(key) = self
            .cache
            .key(&release, epoch)
            .map_err(|_| authorization_unavailable())?
        {
            return Ok(key);
        }
        let key = self
            .keys
            .data_key(ReleaseIdentity {
                skill_id: entry.skill_id.clone(),
                version: entry.version.clone(),
                ciphertext_sha256: entry.ciphertext_sha256.clone(),
            })
            .await
            .map_err(|_| {
                coded(
                    "private_skill_key_unavailable",
                    "The private Skill data key is unavailable.",
                )
            })?;
        self.cache
            .insert_key(release, key, epoch)
            .map_err(|_| authorization_unavailable())
    }

    async fn cached_package(
        &self,
        entry: &BundleEntry,
        epoch: CacheEpoch,
    ) -> Result<Arc<DecryptedPackage>, SkillProviderError> {
        let release = ReleaseKey::from(entry);
        if let Some(package) = self
            .cache
            .package(&release, epoch)
            .map_err(|_| authorization_unavailable())?
        {
            return Ok(package);
        }
        let _fill = self
            .cache
            .package_fill(&release, epoch)
            .await
            .map_err(|_| authorization_unavailable())?;
        if let Some(package) = self
            .cache
            .package_after_fill(&release, epoch)
            .map_err(|_| authorization_unavailable())?
        {
            return Ok(package);
        }
        let key = self.data_key(entry, epoch).await?;
        let package = self.bundle.decrypt_package(entry, &key).map_err(|_| {
            coded(
                "private_skill_decryption_failed",
                "The private Skill package could not be decrypted.",
            )
        })?;
        self.cache
            .insert_package(release, package, epoch)
            .map_err(|_| authorization_unavailable())
    }

    pub(crate) async fn authorized_decrypted_package(
        &self,
        entry: &BundleEntry,
        lease: &OperationLease,
    ) -> Result<AuthorizedDecryptedPackage, SkillProviderError> {
        if !lease.capabilities().contains(&entry.required_capability) {
            return Err(coded(
                "private_skill_not_entitled",
                "The private Skill is not included in this App Server session.",
            ));
        }
        let available_skills = self.available_skill_ids(lease.capabilities());
        if !self.dependencies_available(entry, &available_skills) {
            return Err(dependency_unavailable());
        }
        let package = self.cached_package(entry, lease.epoch()).await?;
        self.ensure_lease_current(lease)?;
        Ok(AuthorizedDecryptedPackage { package })
    }
}

fn private_authority() -> SkillAuthority {
    SkillAuthority::new(
        SkillSourceKind::Custom(AUTHORITY_KIND.to_string()),
        AUTHORITY_ID,
    )
}

fn validate_authority(authority: &SkillAuthority) -> Result<(), SkillProviderError> {
    if authority != &private_authority() {
        return Err(coded(
            "private_skill_package_unknown",
            UNKNOWN_PACKAGE_GUIDANCE,
        ));
    }
    Ok(())
}

fn unavailable(message: &'static str) -> SkillProviderError {
    SkillProviderError::new(message)
}

fn coded(code: &'static str, message: &'static str) -> SkillProviderError {
    SkillProviderError::coded(code, message)
}

fn authorization_unavailable() -> SkillProviderError {
    coded(
        "private_skill_authorization_unavailable",
        "Private Skill authorization is unavailable for this App Server session.",
    )
}

fn dependency_unavailable() -> SkillProviderError {
    coded(
        "private_skill_dependency_unavailable",
        "A required private Skill dependency is unavailable.",
    )
}

#[cfg(test)]
mod tests {
    use super::PrivateSkillProvider;
    use crate::BundleReader;
    use crate::PrivateSkillCacheClearReason;
    use crate::PrivateSkillError;
    use crate::ReleaseIdentity;
    use crate::SkillDataKey;
    use crate::SkillKeyAccess;
    use crate::SkillKeyFuture;
    use std::collections::BTreeSet;
    use std::sync::Arc;

    struct NoKeys;

    impl SkillKeyAccess for NoKeys {
        fn data_key(&self, _release: ReleaseIdentity) -> SkillKeyFuture<'_, SkillDataKey> {
            Box::pin(async { Err(PrivateSkillError::ReleaseKey("unexpected key request")) })
        }
    }

    #[tokio::test]
    async fn authorize_releases_rejects_a_closed_session() {
        let bundle = crate::bundle_format::encode_bundle(&[], &[]).unwrap();
        let provider = PrivateSkillProvider::new(
            Arc::new(BundleReader::new(bundle).unwrap()),
            Arc::new(NoKeys),
        );
        provider.initialize_entitlements(BTreeSet::new()).unwrap();

        provider
            .clear_session(PrivateSkillCacheClearReason::Logout)
            .unwrap();
        let error = provider.authorize_releases(&[]).await.unwrap_err();

        assert_eq!(
            error.code.as_deref(),
            Some("private_skill_authorization_unavailable")
        );
    }

    #[tokio::test]
    async fn sign_out_then_new_sign_in_reopens_authorization() {
        let bundle = crate::bundle_format::encode_bundle(&[], &[]).unwrap();
        let provider = PrivateSkillProvider::new(
            Arc::new(BundleReader::new(bundle).unwrap()),
            Arc::new(NoKeys),
        );
        provider
            .initialize_entitlements(BTreeSet::from(["skill.first".to_string()]))
            .unwrap();
        provider
            .clear_session(PrivateSkillCacheClearReason::Logout)
            .unwrap();
        assert!(provider.authorize_releases(&[]).await.is_err());

        provider
            .initialize_entitlements(BTreeSet::from(["skill.next".to_string()]))
            .unwrap();

        assert!(provider.authorize_releases(&[]).await.is_ok());
        assert_eq!(
            provider.entitlement_snapshot(),
            Some(BTreeSet::from(["skill.next".to_string()]))
        );
    }
}

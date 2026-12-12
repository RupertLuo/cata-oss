use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, MutexGuard};

use crate::SkillDataKey;
use crate::bundle_reader::DecryptedPackage;
use crate::release_key::ReleaseKey;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PrivateSkillCacheConfig {
    pub max_keys: usize,
    pub max_packages: usize,
    pub max_package_bytes: usize,
}

impl Default for PrivateSkillCacheConfig {
    fn default() -> Self {
        Self {
            max_keys: 64,
            max_packages: 8,
            max_package_bytes: 96 * 1024 * 1024,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct PrivateSkillCacheStats {
    pub key_hits: u64,
    pub key_misses: u64,
    pub package_hits: u64,
    pub package_misses: u64,
    pub package_fills: u64,
    pub key_entries: usize,
    pub package_entries: usize,
    pub package_bytes: usize,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PrivateSkillCacheClearReason {
    AccountChange,
    Logout,
    CapabilitiesChanged,
    Shutdown,
}

pub(crate) struct PrivateSkillMemoryCache {
    config: PrivateSkillCacheConfig,
    state: Mutex<CacheState>,
    key_fills: Mutex<BTreeMap<ReleaseKey, Arc<tokio::sync::Mutex<()>>>>,
    package_fills: Mutex<BTreeMap<ReleaseKey, Arc<tokio::sync::Mutex<()>>>>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct CacheEpoch(u64);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct CacheEpochMismatch;

#[derive(Default)]
struct CacheState {
    epoch: u64,
    keys: BTreeMap<ReleaseKey, CacheEntry<SkillDataKey>>,
    packages: BTreeMap<ReleaseKey, PackageEntry>,
    package_bytes: usize,
    sequence: u64,
    stats: PrivateSkillCacheStats,
}

struct CacheEntry<T> {
    value: Arc<T>,
    last_used: u64,
}

struct PackageEntry {
    value: Arc<DecryptedPackage>,
    last_used: u64,
    bytes: usize,
}

impl Default for PrivateSkillMemoryCache {
    fn default() -> Self {
        Self::new(PrivateSkillCacheConfig::default())
    }
}

impl PrivateSkillMemoryCache {
    pub(crate) fn new(config: PrivateSkillCacheConfig) -> Self {
        Self {
            config,
            state: Mutex::new(CacheState::default()),
            key_fills: Mutex::new(BTreeMap::new()),
            package_fills: Mutex::new(BTreeMap::new()),
        }
    }

    pub(crate) async fn key_fill(
        &self,
        release: &ReleaseKey,
        epoch: CacheEpoch,
    ) -> Result<tokio::sync::OwnedMutexGuard<()>, CacheEpochMismatch> {
        let gate = {
            let state = lock(&self.state);
            ensure_state_epoch(&state, epoch)?;
            fill_gate(&self.key_fills, release)
        };
        Ok(gate.lock_owned().await)
    }

    pub(crate) async fn package_fill(
        &self,
        release: &ReleaseKey,
        epoch: CacheEpoch,
    ) -> Result<tokio::sync::OwnedMutexGuard<()>, CacheEpochMismatch> {
        let gate = {
            let state = lock(&self.state);
            ensure_state_epoch(&state, epoch)?;
            fill_gate(&self.package_fills, release)
        };
        Ok(gate.lock_owned().await)
    }

    pub(crate) fn epoch(&self) -> CacheEpoch {
        CacheEpoch(lock(&self.state).epoch)
    }

    pub(crate) fn ensure_epoch(&self, epoch: CacheEpoch) -> Result<(), CacheEpochMismatch> {
        if lock(&self.state).epoch == epoch.0 {
            Ok(())
        } else {
            Err(CacheEpochMismatch)
        }
    }

    pub(crate) fn key(
        &self,
        release: &ReleaseKey,
        epoch: CacheEpoch,
    ) -> Result<Option<Arc<SkillDataKey>>, CacheEpochMismatch> {
        let mut state = lock(&self.state);
        ensure_state_epoch(&state, epoch)?;
        let sequence = next_sequence(&mut state);
        let value = state.keys.get_mut(release).map(|entry| {
            entry.last_used = sequence;
            Arc::clone(&entry.value)
        });
        if value.is_some() {
            state.stats.key_hits = state.stats.key_hits.saturating_add(1);
        } else {
            state.stats.key_misses = state.stats.key_misses.saturating_add(1);
        }
        Ok(value)
    }

    pub(crate) fn insert_key(
        &self,
        release: ReleaseKey,
        key: SkillDataKey,
        epoch: CacheEpoch,
    ) -> Result<Arc<SkillDataKey>, CacheEpochMismatch> {
        let key = Arc::new(key);
        let mut state = lock(&self.state);
        ensure_state_epoch(&state, epoch)?;
        if self.config.max_keys == 0 {
            return Ok(key);
        }
        while state.keys.len() >= self.config.max_keys && !state.keys.contains_key(&release) {
            let Some(oldest) = state
                .keys
                .iter()
                .min_by_key(|(_, entry)| entry.last_used)
                .map(|(release, _)| release.clone())
            else {
                break;
            };
            state.keys.remove(&oldest);
        }
        let last_used = next_sequence(&mut state);
        state.keys.insert(
            release,
            CacheEntry {
                value: Arc::clone(&key),
                last_used,
            },
        );
        Ok(key)
    }

    pub(crate) fn package(
        &self,
        release: &ReleaseKey,
        epoch: CacheEpoch,
    ) -> Result<Option<Arc<DecryptedPackage>>, CacheEpochMismatch> {
        let mut state = lock(&self.state);
        ensure_state_epoch(&state, epoch)?;
        let sequence = next_sequence(&mut state);
        let value = state.packages.get_mut(release).map(|entry| {
            entry.last_used = sequence;
            Arc::clone(&entry.value)
        });
        if value.is_some() {
            state.stats.package_hits = state.stats.package_hits.saturating_add(1);
        } else {
            state.stats.package_misses = state.stats.package_misses.saturating_add(1);
        }
        Ok(value)
    }

    pub(crate) fn package_after_fill(
        &self,
        release: &ReleaseKey,
        epoch: CacheEpoch,
    ) -> Result<Option<Arc<DecryptedPackage>>, CacheEpochMismatch> {
        let mut state = lock(&self.state);
        ensure_state_epoch(&state, epoch)?;
        let sequence = next_sequence(&mut state);
        Ok(state.packages.get_mut(release).map(|entry| {
            entry.last_used = sequence;
            Arc::clone(&entry.value)
        }))
    }

    pub(crate) fn insert_package(
        &self,
        release: ReleaseKey,
        package: DecryptedPackage,
        epoch: CacheEpoch,
    ) -> Result<Arc<DecryptedPackage>, CacheEpochMismatch> {
        let package = Arc::new(package);
        let bytes = package.byte_len();
        let mut state = lock(&self.state);
        ensure_state_epoch(&state, epoch)?;
        state.stats.package_fills = state.stats.package_fills.saturating_add(1);
        if self.config.max_packages == 0 || bytes > self.config.max_package_bytes {
            return Ok(package);
        }
        if state.packages.contains_key(&release) {
            remove_package(&mut state, &release);
        }
        while (!state.packages.is_empty())
            && (state.packages.len() >= self.config.max_packages
                || state.package_bytes.saturating_add(bytes) > self.config.max_package_bytes)
        {
            let Some(oldest) = state
                .packages
                .iter()
                .min_by_key(|(_, entry)| entry.last_used)
                .map(|(release, _)| release.clone())
            else {
                break;
            };
            remove_package(&mut state, &oldest);
        }
        let last_used = next_sequence(&mut state);
        state.package_bytes = state.package_bytes.saturating_add(bytes);
        state.packages.insert(
            release,
            PackageEntry {
                value: Arc::clone(&package),
                last_used,
                bytes,
            },
        );
        Ok(package)
    }

    pub(crate) fn stats(&self) -> PrivateSkillCacheStats {
        let state = lock(&self.state);
        PrivateSkillCacheStats {
            key_entries: state.keys.len(),
            package_entries: state.packages.len(),
            package_bytes: state.package_bytes,
            ..state.stats
        }
    }

    pub(crate) fn clear(&self) {
        let mut state = lock(&self.state);
        let epoch = state.epoch.wrapping_add(1);
        *state = CacheState {
            epoch,
            ..CacheState::default()
        };
        lock(&self.key_fills).clear();
        lock(&self.package_fills).clear();
    }
}

fn ensure_state_epoch(state: &CacheState, epoch: CacheEpoch) -> Result<(), CacheEpochMismatch> {
    if state.epoch == epoch.0 {
        Ok(())
    } else {
        Err(CacheEpochMismatch)
    }
}

fn next_sequence(state: &mut CacheState) -> u64 {
    state.sequence = state.sequence.saturating_add(1);
    state.sequence
}

fn remove_package(state: &mut CacheState, release: &ReleaseKey) {
    if let Some(entry) = state.packages.remove(release) {
        state.package_bytes = state.package_bytes.saturating_sub(entry.bytes);
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

fn fill_gate(
    gates: &Mutex<BTreeMap<ReleaseKey, Arc<tokio::sync::Mutex<()>>>>,
    release: &ReleaseKey,
) -> Arc<tokio::sync::Mutex<()>> {
    Arc::clone(
        lock(gates)
            .entry(release.clone())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
    )
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::Mutex;

    use super::lock;

    #[test]
    fn cache_mutex_recovers_after_poisoning() {
        let mutex = Arc::new(Mutex::new(7));
        let poison = Arc::clone(&mutex);
        assert!(
            std::thread::spawn(move || {
                let _guard = lock(&poison);
                panic!("poison cache mutex");
            })
            .join()
            .is_err()
        );
        assert_eq!(*lock(&mutex), 7);
        *lock(&mutex) = 9;
        assert_eq!(*lock(&mutex), 9);
    }
}

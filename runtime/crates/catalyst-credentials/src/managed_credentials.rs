use std::collections::BTreeMap;
use std::sync::RwLock;
use std::time::Duration;
use std::time::Instant;

use secrecy::SecretString;
use tokio::sync::OwnedRwLockReadGuard;
use tokio::sync::RwLock as AsyncRwLock;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ManagedCredentialCacheError;

impl std::fmt::Display for ManagedCredentialCacheError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("managed credential cache is unavailable")
    }
}

impl std::error::Error for ManagedCredentialCacheError {}

pub struct ManagedCredentialCache {
    state: RwLock<ManagedCredentialState>,
    ownership: std::sync::Arc<AsyncRwLock<()>>,
}

#[derive(Default)]
struct ManagedCredentialState {
    values: BTreeMap<String, SecretString>,
    credential_set_id: Option<u64>,
    expires_at: Option<Instant>,
}

impl Default for ManagedCredentialCache {
    fn default() -> Self {
        Self {
            state: RwLock::new(ManagedCredentialState::default()),
            ownership: std::sync::Arc::new(AsyncRwLock::new(())),
        }
    }
}

impl ManagedCredentialCache {
    fn replace_unlocked(
        &self,
        values: BTreeMap<String, SecretString>,
        credential_set_id: Option<u64>,
        ttl: Option<Duration>,
    ) -> Result<(), ManagedCredentialCacheError> {
        let mut current = self
            .state
            .write()
            .map_err(|_| ManagedCredentialCacheError)?;
        *current = ManagedCredentialState {
            values,
            credential_set_id,
            expires_at: ttl.and_then(|duration| Instant::now().checked_add(duration)),
        };
        Ok(())
    }

    #[cfg(any(test, feature = "test-support"))]
    pub fn replace(
        &self,
        values: BTreeMap<String, SecretString>,
    ) -> Result<(), ManagedCredentialCacheError> {
        self.replace_unlocked(values, None, None)
    }

    pub fn get(
        &self,
        provider_id: &str,
    ) -> Result<Option<SecretString>, ManagedCredentialCacheError> {
        self.state
            .read()
            .map(|state| state.values.get(provider_id).cloned())
            .map_err(|_| ManagedCredentialCacheError)
    }

    #[cfg(any(test, feature = "test-support"))]
    pub fn clear(&self) -> Result<(), ManagedCredentialCacheError> {
        self.replace_unlocked(BTreeMap::new(), None, None)
    }

    pub async fn replace_authoritatively(
        &self,
        values: BTreeMap<String, SecretString>,
    ) -> Result<(), ManagedCredentialCacheError> {
        let _ownership = self.ownership.write().await;
        self.replace_unlocked(values, None, None)
    }

    pub async fn replace_authoritatively_versioned(
        &self,
        values: BTreeMap<String, SecretString>,
        credential_set_id: u64,
        ttl: Duration,
    ) -> Result<(), ManagedCredentialCacheError> {
        let _ownership = self.ownership.write().await;
        self.replace_unlocked(values, Some(credential_set_id), Some(ttl))
    }

    pub async fn clear_authoritatively(&self) -> Result<(), ManagedCredentialCacheError> {
        self.replace_authoritatively(BTreeMap::new()).await
    }

    pub(crate) async fn mutation_guard(&self) -> OwnedRwLockReadGuard<()> {
        self.ownership.clone().read_owned().await
    }

    pub fn contains_exactly(
        &self,
        provider_ids: &[&str],
    ) -> Result<bool, ManagedCredentialCacheError> {
        self.state
            .read()
            .map(|state| {
                state.values.len() == provider_ids.len()
                    && provider_ids
                        .iter()
                        .all(|provider_id| state.values.contains_key(*provider_id))
            })
            .map_err(|_| ManagedCredentialCacheError)
    }

    pub fn is_fresh_exactly(
        &self,
        provider_ids: &[&str],
    ) -> Result<bool, ManagedCredentialCacheError> {
        self.state
            .read()
            .map(|state| {
                state.credential_set_id.is_some()
                    && state
                        .expires_at
                        .is_some_and(|expires_at| expires_at > Instant::now())
                    && state.values.len() == provider_ids.len()
                    && provider_ids
                        .iter()
                        .all(|provider_id| state.values.contains_key(*provider_id))
            })
            .map_err(|_| ManagedCredentialCacheError)
    }

    pub fn fresh_exact_set_size(
        &self,
        provider_sets: &[&[&str]],
    ) -> Result<Option<usize>, ManagedCredentialCacheError> {
        self.state
            .read()
            .map(|state| {
                let fresh = state.credential_set_id.is_some()
                    && state
                        .expires_at
                        .is_some_and(|expires_at| expires_at > Instant::now());
                if !fresh {
                    return None;
                }
                provider_sets.iter().find_map(|provider_ids| {
                    (state.values.len() == provider_ids.len()
                        && provider_ids
                            .iter()
                            .all(|provider_id| state.values.contains_key(*provider_id)))
                    .then_some(provider_ids.len())
                })
            })
            .map_err(|_| ManagedCredentialCacheError)
    }
}

impl std::fmt::Debug for ManagedCredentialCache {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let provider_ids = self
            .state
            .read()
            .map(|state| state.values.keys().cloned().collect::<Vec<_>>())
            .unwrap_or_default();
        formatter
            .debug_struct("ManagedCredentialCache")
            .field("provider_ids", &provider_ids)
            .finish()
    }
}

#[cfg(test)]
mod tests {
    use secrecy::ExposeSecret;

    use super::*;

    #[test]
    fn replacement_is_atomic_and_debug_redacts_values() {
        let cache = ManagedCredentialCache::default();
        cache
            .replace(BTreeMap::from([(
                "deepseek".to_string(),
                SecretString::from("first-secret"),
            )]))
            .unwrap();
        cache
            .replace(BTreeMap::from([(
                "tavily".to_string(),
                SecretString::from("second-secret"),
            )]))
            .unwrap();

        assert!(cache.get("deepseek").unwrap().is_none());
        assert_eq!(
            cache.get("tavily").unwrap().unwrap().expose_secret(),
            "second-secret"
        );
        let debug = format!("{cache:?}");
        assert!(!debug.contains("first-secret"));
        assert!(!debug.contains("second-secret"));
    }

    #[test]
    fn completeness_requires_the_exact_managed_provider_set() {
        let cache = ManagedCredentialCache::default();
        assert!(
            !cache
                .contains_exactly(&["deepseek", "siliconflow", "tavily"])
                .unwrap()
        );
        cache
            .replace(BTreeMap::from([
                ("deepseek".to_string(), SecretString::from("one")),
                ("siliconflow".to_string(), SecretString::from("two")),
                ("tavily".to_string(), SecretString::from("three")),
            ]))
            .unwrap();
        assert!(
            cache
                .contains_exactly(&["deepseek", "siliconflow", "tavily"])
                .unwrap()
        );
        assert!(
            !cache
                .contains_exactly(&["deepseek", "siliconflow"])
                .unwrap()
        );
    }

    #[tokio::test]
    async fn versioned_entries_expire_without_exposing_or_partially_replacing_values() {
        let cache = ManagedCredentialCache::default();
        let values = BTreeMap::from([(
            "deepseek".to_string(),
            SecretString::from("versioned-secret"),
        )]);
        cache
            .replace_authoritatively_versioned(values, 12, Duration::from_secs(60))
            .await
            .unwrap();
        assert!(cache.is_fresh_exactly(&["deepseek"]).unwrap());
        cache
            .replace_authoritatively_versioned(
                BTreeMap::from([("deepseek".to_string(), SecretString::from("expired-secret"))]),
                13,
                Duration::ZERO,
            )
            .await
            .unwrap();
        assert!(!cache.is_fresh_exactly(&["deepseek"]).unwrap());
    }

    #[tokio::test]
    async fn freshness_accepts_only_one_of_the_explicit_exact_sets() {
        let cache = ManagedCredentialCache::default();
        cache
            .replace_authoritatively_versioned(
                BTreeMap::from([
                    ("deepseek".to_string(), SecretString::from("one")),
                    ("qwen".to_string(), SecretString::from("two")),
                ]),
                5,
                Duration::from_secs(60),
            )
            .await
            .unwrap();
        assert_eq!(
            cache
                .fresh_exact_set_size(&[&["deepseek", "qwen"], &["deepseek"]])
                .unwrap(),
            Some(2)
        );
        assert_eq!(
            cache
                .fresh_exact_set_size(&[&["qwen"], &["deepseek"]])
                .unwrap(),
            None
        );
    }
}

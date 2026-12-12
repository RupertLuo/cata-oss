use std::future::Future;
use std::time::{Duration, Instant};

use tokio::sync::Mutex;

#[derive(Debug)]
pub(crate) struct PluginCatalogCache<T> {
    ttl: Duration,
    value: Mutex<Option<(Instant, T)>>,
}

impl<T: Clone> PluginCatalogCache<T> {
    pub(crate) fn new(ttl: Duration) -> Self {
        Self {
            ttl,
            value: Mutex::new(None),
        }
    }

    pub(crate) async fn get_or_try_init<E, F, Fut>(&self, load: F) -> Result<T, E>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<T, E>>,
    {
        let mut value = self.value.lock().await;
        if let Some((loaded_at, cached)) = value.as_ref()
            && loaded_at.elapsed() < self.ttl
        {
            return Ok(cached.clone());
        }
        let loaded = load().await?;
        *value = Some((Instant::now(), loaded.clone()));
        Ok(loaded)
    }

    pub(crate) async fn invalidate(&self) {
        *self.value.lock().await = None;
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    use super::PluginCatalogCache;

    #[tokio::test]
    async fn reuses_loaded_value_within_ttl() {
        let cache = PluginCatalogCache::new(Duration::from_secs(60));
        let loads = AtomicUsize::new(0);

        let first = cache
            .get_or_try_init(|| async {
                loads.fetch_add(1, Ordering::SeqCst);
                Ok::<_, ()>(vec!["plugin-a".to_string()])
            })
            .await
            .unwrap();
        let second = cache
            .get_or_try_init(|| async {
                loads.fetch_add(1, Ordering::SeqCst);
                Ok::<_, ()>(vec!["plugin-b".to_string()])
            })
            .await
            .unwrap();

        assert_eq!(first, ["plugin-a"]);
        assert_eq!(second, first);
        assert_eq!(loads.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn reloads_value_after_ttl_expires() {
        let cache = PluginCatalogCache::new(Duration::from_millis(5));
        let loads = AtomicUsize::new(0);

        let first = cache
            .get_or_try_init(|| async {
                loads.fetch_add(1, Ordering::SeqCst);
                Ok::<_, ()>("first".to_string())
            })
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(15)).await;
        let second = cache
            .get_or_try_init(|| async {
                loads.fetch_add(1, Ordering::SeqCst);
                Ok::<_, ()>("second".to_string())
            })
            .await
            .unwrap();

        assert_eq!(first, "first");
        assert_eq!(second, "second");
        assert_eq!(loads.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn invalidation_forces_the_next_load() {
        let cache = PluginCatalogCache::new(Duration::from_secs(60));
        let loads = AtomicUsize::new(0);

        cache
            .get_or_try_init(|| async {
                loads.fetch_add(1, Ordering::SeqCst);
                Ok::<_, ()>("before".to_string())
            })
            .await
            .unwrap();
        cache.invalidate().await;
        let refreshed = cache
            .get_or_try_init(|| async {
                loads.fetch_add(1, Ordering::SeqCst);
                Ok::<_, ()>("after".to_string())
            })
            .await
            .unwrap();

        assert_eq!(refreshed, "after");
        assert_eq!(loads.load(Ordering::SeqCst), 2);
    }
}

use std::collections::{HashMap, VecDeque};
use std::path::Path;
use std::sync::{Arc, Mutex, RwLock};

use tokio::task::JoinSet;

use super::{
    RssArticlePage, RssArticleQuery, RssCatalog, RssDueSource, RssError, RssFeedCommit,
    RssFeedFetch, RssHttpValidators, RssHubClient, RssRegistrySource, RssSourceGroup,
    RssSourceMetadata, RssStore,
};

const FEED_CONCURRENCY: usize = 4;
const SUCCESS_POLL_MS: i64 = 10 * 60 * 1_000;
const FAILURE_BACKOFF_MINUTES: [i64; 6] = [1, 2, 4, 8, 16, 30];

#[derive(Clone)]
pub struct RssService {
    store: Arc<Mutex<RssStore>>,
    client: RssHubClient,
    feed_urls: Arc<RwLock<HashMap<String, reqwest::Url>>>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RssSyncProgress {
    pub completed: usize,
    pub total: usize,
    pub succeeded: usize,
    pub failed: usize,
    pub article_discovered: usize,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RssSyncSummary {
    pub source_total: usize,
    pub source_succeeded: usize,
    pub source_failed: usize,
    pub article_discovered: usize,
    pub registry_refresh_requested: bool,
    pub all_remote_unavailable: bool,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RssConversationReference {
    pub id: String,
    pub title: String,
    pub source: String,
    pub canonical_url: String,
}

pub type RssSyncObserver = Arc<dyn Fn(RssSyncProgress) + Send + Sync>;

struct FeedJob {
    due: RssDueSource,
    feed_url: reqwest::Url,
}

struct CompletedFeed {
    due: RssDueSource,
    result: Result<RssFeedFetch, super::RssFeedFailure>,
}

impl RssService {
    pub fn open(root: impl AsRef<Path>, client: RssHubClient) -> Result<Self, RssError> {
        Ok(Self {
            store: Arc::new(Mutex::new(RssStore::open(root)?)),
            client,
            feed_urls: Arc::new(RwLock::new(HashMap::new())),
        })
    }

    pub async fn refresh_registry(&self, now_ms: i64) -> Result<RssCatalog, RssError> {
        if now_ms < 0 {
            return Err(RssError::InvalidRegistry);
        }
        let registry = self.client.registry().await?;
        let metadata = registry
            .sources
            .iter()
            .map(|source| RssSourceMetadata {
                source_id: source.source_id.clone(),
                name: source.name.clone(),
                category: source.category.clone(),
                source_group: source.source_group,
                sort_order: source.sort_order,
            })
            .collect::<Vec<_>>();
        let next_urls = registry
            .sources
            .into_iter()
            .map(|source| (source.source_id, source.feed_url))
            .collect::<HashMap<_, _>>();
        let catalog = {
            let mut store = self.store.lock().map_err(|_| RssError::Storage)?;
            store.apply_registry(&metadata, now_ms)?;
            store.catalog()?
        };
        *self.feed_urls.write().map_err(|_| RssError::Storage)? = next_urls;
        Ok(catalog)
    }

    pub async fn sync_due(
        &self,
        now_ms: i64,
        maximum: usize,
        observer: RssSyncObserver,
    ) -> Result<RssSyncSummary, RssError> {
        if now_ms < 0 {
            return Err(RssError::Storage);
        }
        let due = self
            .store
            .lock()
            .map_err(|_| RssError::Storage)?
            .due_sources(now_ms, maximum)?;
        let source_total = due.len();
        let urls = self
            .feed_urls
            .read()
            .map_err(|_| RssError::Storage)?
            .clone();
        let mut pending = VecDeque::new();
        let mut missing_urls = 0;
        for due in due {
            if let Some(feed_url) = urls.get(&due.source_id) {
                pending.push_back(FeedJob {
                    due,
                    feed_url: feed_url.clone(),
                });
            } else {
                missing_urls += 1;
            }
        }
        let mut progress = RssSyncProgress {
            completed: missing_urls,
            total: source_total,
            succeeded: 0,
            failed: missing_urls,
            article_discovered: 0,
        };
        observer(progress.clone());

        let attempted = pending.len();
        let mut tasks = JoinSet::new();
        fill_tasks(&mut tasks, &mut pending, &self.client);
        let mut registry_refresh_requested = false;
        while let Some(completed) = tasks.join_next().await {
            let completed = completed.map_err(|_| RssError::FeedTransport)?;
            match completed.result {
                Ok(RssFeedFetch::NotModified { validators }) => {
                    self.store
                        .lock()
                        .map_err(|_| RssError::Storage)?
                        .save_not_modified(
                            &completed.due.source_id,
                            &validators,
                            now_ms,
                            now_ms.saturating_add(SUCCESS_POLL_MS),
                        )?;
                    progress.succeeded += 1;
                }
                Ok(RssFeedFetch::Updated { validators, items }) => {
                    let discovered = self
                        .store
                        .lock()
                        .map_err(|_| RssError::Storage)?
                        .save_feed_success(&RssFeedCommit {
                            source_id: completed.due.source_id,
                            validators,
                            items,
                            now_ms,
                            next_poll_at_ms: now_ms.saturating_add(SUCCESS_POLL_MS),
                        })?;
                    progress.succeeded += 1;
                    progress.article_discovered =
                        progress.article_discovered.saturating_add(discovered);
                }
                Err(failure) => {
                    let next_poll_at_ms = failure_next_poll_at(
                        now_ms,
                        completed.due.consecutive_failures,
                        failure.retry_after_ms,
                    );
                    self.store
                        .lock()
                        .map_err(|_| RssError::Storage)?
                        .save_failure(
                            &completed.due.source_id,
                            failure.code,
                            now_ms,
                            next_poll_at_ms,
                        )?;
                    registry_refresh_requested |= failure.refresh_registry;
                    progress.failed += 1;
                }
            }
            progress.completed += 1;
            observer(progress.clone());
            fill_tasks(&mut tasks, &mut pending, &self.client);
        }
        Ok(RssSyncSummary {
            source_total,
            source_succeeded: progress.succeeded,
            source_failed: progress.failed,
            article_discovered: progress.article_discovered,
            registry_refresh_requested,
            all_remote_unavailable: source_total > 0 && (attempted == 0 || progress.succeeded == 0),
        })
    }

    /// Trusted registry URL, retained in memory and never supplied by the renderer.
    pub fn feed_url(&self, source_id: &str) -> Option<reqwest::Url> {
        self.feed_urls.read().ok()?.get(source_id).cloned()
    }

    pub fn catalog(&self) -> Result<RssCatalog, RssError> {
        self.store.lock().map_err(|_| RssError::Storage)?.catalog()
    }

    pub fn has_due_sources(&self, now_ms: i64) -> Result<bool, RssError> {
        Ok(!self
            .store
            .lock()
            .map_err(|_| RssError::Storage)?
            .due_sources(now_ms, 1)?
            .is_empty())
    }

    pub fn list_articles(&self, query: &RssArticleQuery) -> Result<RssArticlePage, RssError> {
        self.store
            .lock()
            .map_err(|_| RssError::Storage)?
            .list_articles(query)
    }

    pub fn find_article_ids(
        &self,
        matches: impl FnMut(&str) -> bool,
    ) -> Result<Vec<(String, String)>, RssError> {
        self.store
            .lock()
            .map_err(|_| RssError::Storage)?
            .find_article_ids(matches)
    }

    pub fn conversation_reference(
        &self,
        article_id: &str,
    ) -> Result<RssConversationReference, RssError> {
        if article_id.is_empty() || article_id.len() > 200 || article_id.contains('\0') {
            return Err(RssError::Storage);
        }
        let article = self
            .store
            .lock()
            .map_err(|_| RssError::Storage)?
            .article(article_id)?
            .ok_or(RssError::Storage)?;
        Ok(RssConversationReference {
            id: article.article_id,
            title: article.title,
            source: article.source_name,
            canonical_url: article.original_url,
        })
    }

    pub fn export_for_home(&self) -> Result<super::RssHomeExport, RssError> {
        let store = self.store.lock().map_err(|_| RssError::Storage)?;
        let catalog = store.catalog()?;
        let mut articles = Vec::new();
        let mut offset = 0;
        loop {
            let page = store.list_articles(&RssArticleQuery {
                offset,
                limit: 200,
                ..RssArticleQuery::default()
            })?;
            articles.extend(page.data);
            let Some(next_offset) = page.next_offset else {
                break;
            };
            offset = next_offset;
        }
        Ok(super::RssHomeExport {
            sources: catalog.sources.iter().map(Into::into).collect(),
            articles: articles.iter().map(Into::into).collect(),
        })
    }

    pub fn try_acquire_poll_lease(
        &self,
        holder: &str,
        now_ms: i64,
        expires_at_ms: i64,
    ) -> Result<bool, RssError> {
        self.store
            .lock()
            .map_err(|_| RssError::Storage)?
            .try_acquire_poll_lease(holder, now_ms, expires_at_ms)
    }

    pub fn release_poll_lease(&self, holder: &str) -> Result<(), RssError> {
        self.store
            .lock()
            .map_err(|_| RssError::Storage)?
            .release_poll_lease(holder)
    }
}

fn fill_tasks(
    tasks: &mut JoinSet<CompletedFeed>,
    pending: &mut VecDeque<FeedJob>,
    client: &RssHubClient,
) {
    while tasks.len() < FEED_CONCURRENCY {
        let Some(job) = pending.pop_front() else {
            break;
        };
        let client = client.clone();
        tasks.spawn(async move {
            let source = RssRegistrySource {
                source_id: job.due.source_id.clone(),
                name: String::new(),
                category: String::new(),
                source_group: RssSourceGroup::Global,
                sort_order: 0,
                feed_url: job.feed_url,
            };
            let validators = RssHttpValidators {
                etag: job.due.etag.clone(),
                last_modified: job.due.last_modified.clone(),
            };
            CompletedFeed {
                due: job.due,
                result: client.feed(&source, &validators).await,
            }
        });
    }
}

fn failure_next_poll_at(
    now_ms: i64,
    consecutive_failures: u32,
    retry_after_ms: Option<i64>,
) -> i64 {
    let index = usize::try_from(consecutive_failures)
        .unwrap_or(usize::MAX)
        .min(FAILURE_BACKOFF_MINUTES.len() - 1);
    let backoff_ms = FAILURE_BACKOFF_MINUTES[index] * 60 * 1_000;
    now_ms.saturating_add(backoff_ms.max(retry_after_ms.unwrap_or(0)))
}

#[cfg(test)]
mod tests {
    // Core source sync/cache preservation, registry-before-feed gating, local article lookup,
    // not-modified/auth outcomes and backoff. The fifty-source case proves the four-request cap;
    // only that case delays feed responses to create overlap.
    // Fixture owner: this module's case-local TestServer (ephemeral loopback, abort-on-drop task)
    // and TempDir/store; synthetic registry/feed responses never reach a real RSS endpoint.
    // Trigger: RSS service, request scheduling or shared server/store fixture changes.
    // Minimum: cargo test --locked -p catalyst-selected-channel --lib rss::service::tests::<case> -- --exact
    // Use full names per 320; shared fixture changes select rss::service::tests as a group.
    // Does not prove real RSS availability or parser compatibility; client parsing has its own owner.
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use axum::Router;
    use axum::body::Body;
    use axum::extract::{Path, State};
    use axum::http::{Response, StatusCode};
    use axum::routing::get;
    use tempfile::tempdir;
    use tokio::net::TcpListener;

    use super::{RssService, RssSyncProgress, failure_next_poll_at};
    use crate::rss::{RssArticleQuery, RssError, RssHubClient, RssSourceGroup};

    #[derive(Clone)]
    enum FeedMode {
        Updated,
        NotModified,
        Status(StatusCode),
    }

    #[derive(Clone)]
    struct TestState {
        origin: String,
        sources: Arc<Mutex<Vec<String>>>,
        invalid_registry: Arc<AtomicBool>,
        modes: Arc<Mutex<HashMap<String, FeedMode>>>,
        feed_requests: Arc<AtomicUsize>,
        hold_requests_for_overlap: Arc<AtomicBool>,
        active_requests: Arc<AtomicUsize>,
        maximum_active: Arc<AtomicUsize>,
    }

    struct TestServer {
        base_url: String,
        state: TestState,
        task: tokio::task::JoinHandle<()>,
    }

    impl TestServer {
        async fn new(source_ids: &[&str]) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let origin = format!("http://{address}");
            let base_url = format!("{origin}/rss-hub/");
            let state = TestState {
                origin,
                sources: Arc::new(Mutex::new(
                    source_ids.iter().map(|value| (*value).to_owned()).collect(),
                )),
                invalid_registry: Arc::new(AtomicBool::new(false)),
                modes: Arc::new(Mutex::new(HashMap::new())),
                feed_requests: Arc::new(AtomicUsize::new(0)),
                hold_requests_for_overlap: Arc::new(AtomicBool::new(false)),
                active_requests: Arc::new(AtomicUsize::new(0)),
                maximum_active: Arc::new(AtomicUsize::new(0)),
            };
            let application = Router::new()
                .route("/rss-hub-urls.json", get(registry))
                .route("/rss-hub/{source_id}", get(feed))
                .with_state(state.clone());
            let task = tokio::spawn(async move {
                axum::serve(listener, application).await.unwrap();
            });
            Self {
                base_url,
                state,
                task,
            }
        }

        fn client(&self) -> RssHubClient {
            RssHubClient::new(&self.base_url).unwrap()
        }

        fn mode(&self, source_id: &str, mode: FeedMode) {
            self.state
                .modes
                .lock()
                .unwrap()
                .insert(source_id.to_owned(), mode);
        }
    }

    impl Drop for TestServer {
        fn drop(&mut self) {
            self.task.abort();
        }
    }

    async fn registry(State(state): State<TestState>) -> Response<Body> {
        if state.invalid_registry.load(Ordering::SeqCst) {
            return Response::builder()
                .status(StatusCode::OK)
                .header("content-type", "application/json")
                .body(Body::from("{}"))
                .unwrap();
        }
        let sources = state.sources.lock().unwrap().clone();
        let entries = sources
            .iter()
            .enumerate()
            .map(|(index, source_id)| {
                serde_json::json!({
                    "name": format!("来源{source_id}"),
                    "category": if index % 2 == 0 { "宏观" } else { "产业" },
                    "source_group": if index % 2 == 0 { "CHINA" } else { "GLOBAL" },
                    "url": format!("{}/rss-hub/{source_id}?code=secret-access-code", state.origin),
                })
            })
            .collect::<Vec<_>>();
        Response::builder()
            .status(StatusCode::OK)
            .header("content-type", "application/json")
            .body(Body::from(serde_json::to_vec(&entries).unwrap()))
            .unwrap()
    }

    async fn feed(State(state): State<TestState>, Path(source_id): Path<String>) -> Response<Body> {
        state.feed_requests.fetch_add(1, Ordering::SeqCst);
        let active = state.active_requests.fetch_add(1, Ordering::SeqCst) + 1;
        state.maximum_active.fetch_max(active, Ordering::SeqCst);
        // Only the real HTTP concurrency case needs requests to overlap. Other core
        // registry/cache/auth cases respond immediately and do not pay this delay.
        if state.hold_requests_for_overlap.load(Ordering::SeqCst) {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        state.active_requests.fetch_sub(1, Ordering::SeqCst);
        match state
            .modes
            .lock()
            .unwrap()
            .get(&source_id)
            .cloned()
            .unwrap_or(FeedMode::Updated)
        {
            FeedMode::Updated => Response::builder()
                .status(StatusCode::OK)
                .header("content-type", "application/rss+xml")
                .header("etag", format!("\"{source_id}-v1\""))
                .body(Body::from(format!(
                    r#"<?xml version="1.0"?><rss version="2.0"><channel>
                    <title>行业信息</title><link>https://rss.example/</link><description>测试</description>
                    <item><title>文章{source_id}</title><link>https://news.example/{source_id}</link></item>
                    </channel></rss>"#
                )))
                .unwrap(),
            FeedMode::NotModified => Response::builder()
                .status(StatusCode::NOT_MODIFIED)
                .body(Body::empty())
                .unwrap(),
            FeedMode::Status(status) => Response::builder()
                .status(status)
                .body(Body::empty())
                .unwrap(),
        }
    }

    fn observer() -> (Arc<Mutex<Vec<RssSyncProgress>>>, super::RssSyncObserver) {
        let progress = Arc::new(Mutex::new(Vec::new()));
        let captured = Arc::clone(&progress);
        (
            progress,
            Arc::new(move |value| captured.lock().unwrap().push(value)),
        )
    }

    fn database_contains(root: &std::path::Path, needle: &[u8]) -> bool {
        std::fs::read_dir(root).unwrap().flatten().any(|entry| {
            entry
                .file_type()
                .ok()
                .is_some_and(|file_type| file_type.is_file())
                && std::fs::read(entry.path())
                    .ok()
                    .is_some_and(|bytes| bytes.windows(needle.len()).any(|window| window == needle))
        })
    }

    #[tokio::test]
    async fn service_syncs_sources_independently_without_persisting_access_codes() {
        let server = TestServer::new(&["a", "b"]).await;
        server.mode("b", FeedMode::Status(StatusCode::INTERNAL_SERVER_ERROR));
        let root = tempdir().unwrap();
        let service = RssService::open(root.path(), server.client()).unwrap();
        service.refresh_registry(1_000).await.unwrap();
        assert_eq!(
            service
                .catalog()
                .unwrap()
                .sources
                .into_iter()
                .map(|source| source.source_group)
                .collect::<Vec<_>>(),
            vec![Some(RssSourceGroup::China), Some(RssSourceGroup::Global)]
        );
        assert!(!database_contains(root.path(), b"secret-access-code"));

        let (progress, observer) = observer();
        let summary = service.sync_due(2_000, 14, observer).await.unwrap();
        assert_eq!(summary.source_total, 2);
        assert_eq!(summary.source_succeeded, 1);
        assert_eq!(summary.source_failed, 1);
        assert_eq!(summary.article_discovered, 1);
        assert!(!summary.all_remote_unavailable);
        assert_eq!(
            service
                .list_articles(&RssArticleQuery::default())
                .unwrap()
                .data
                .len(),
            1
        );
        assert_eq!(progress.lock().unwrap().last().unwrap().completed, 2);
    }

    #[tokio::test]
    async fn registry_failure_preserves_the_last_memory_url_map() {
        let server = TestServer::new(&["a"]).await;
        let root = tempdir().unwrap();
        let service = RssService::open(root.path(), server.client()).unwrap();
        service.refresh_registry(1_000).await.unwrap();
        server.state.invalid_registry.store(true, Ordering::SeqCst);
        assert_eq!(
            service.refresh_registry(1_500).await.unwrap_err(),
            RssError::InvalidRegistry
        );

        let summary = service.sync_due(2_000, 14, Arc::new(|_| {})).await.unwrap();
        assert_eq!(summary.source_succeeded, 1);
        assert_eq!(server.state.feed_requests.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn restart_reads_local_data_but_does_not_request_feeds_before_registry_success() {
        let server = TestServer::new(&["a"]).await;
        let root = tempdir().unwrap();
        {
            let service = RssService::open(root.path(), server.client()).unwrap();
            service.refresh_registry(1_000).await.unwrap();
            service.sync_due(2_000, 14, Arc::new(|_| {})).await.unwrap();
        }
        let requests_before = server.state.feed_requests.load(Ordering::SeqCst);
        let restarted = RssService::open(root.path(), server.client()).unwrap();
        let summary = restarted
            .sync_due(700_000, 14, Arc::new(|_| {}))
            .await
            .unwrap();
        assert!(summary.all_remote_unavailable);
        assert_eq!(
            server.state.feed_requests.load(Ordering::SeqCst),
            requests_before
        );
        assert_eq!(
            restarted
                .list_articles(&RssArticleQuery::default())
                .unwrap()
                .data
                .len(),
            1
        );
    }

    #[tokio::test]
    async fn service_limits_fifty_source_batch_to_four_concurrent_requests() {
        let ids = (0..60)
            .map(|index| format!("source-{index}"))
            .collect::<Vec<_>>();
        let id_refs = ids.iter().map(String::as_str).collect::<Vec<_>>();
        let server = TestServer::new(&id_refs).await;
        server
            .state
            .hold_requests_for_overlap
            .store(true, Ordering::SeqCst);
        let root = tempdir().unwrap();
        let service = RssService::open(root.path(), server.client()).unwrap();
        service.refresh_registry(1_000).await.unwrap();

        let summary = service.sync_due(2_000, 50, Arc::new(|_| {})).await.unwrap();

        assert_eq!(summary.source_total, 50);
        assert_eq!(summary.source_succeeded, 50);
        assert_eq!(server.state.feed_requests.load(Ordering::SeqCst), 50);
        assert_eq!(server.state.maximum_active.load(Ordering::SeqCst), 4);
    }

    #[tokio::test]
    async fn conversation_reference_reads_only_the_local_article() {
        let server = TestServer::new(&["a"]).await;
        let root = tempdir().unwrap();
        let service = RssService::open(root.path(), server.client()).unwrap();
        service.refresh_registry(1_000).await.unwrap();
        service.sync_due(2_000, 14, Arc::new(|_| {})).await.unwrap();
        let article = service
            .list_articles(&RssArticleQuery::default())
            .unwrap()
            .data
            .remove(0);
        let requests_before = server.state.feed_requests.load(Ordering::SeqCst);

        let reference = service.conversation_reference(&article.article_id).unwrap();

        assert_eq!(reference.id, article.article_id);
        assert_eq!(reference.title, "文章a");
        assert_eq!(reference.source, "来源a");
        assert_eq!(reference.canonical_url, "https://news.example/a");
        assert!(service.conversation_reference("rss-missing").is_err());
        assert_eq!(
            server.state.feed_requests.load(Ordering::SeqCst),
            requests_before
        );
    }

    #[tokio::test]
    async fn service_does_not_request_a_feed_when_no_source_is_due() {
        let server = TestServer::new(&["a"]).await;
        let root = tempdir().unwrap();
        let service = RssService::open(root.path(), server.client()).unwrap();
        service.refresh_registry(1_000).await.unwrap();
        service.sync_due(2_000, 50, Arc::new(|_| {})).await.unwrap();
        let requests_after_success = server.state.feed_requests.load(Ordering::SeqCst);

        let summary = service.sync_due(2_001, 50, Arc::new(|_| {})).await.unwrap();

        assert_eq!(summary.source_total, 0);
        assert_eq!(
            server.state.feed_requests.load(Ordering::SeqCst),
            requests_after_success,
        );
    }

    #[tokio::test]
    async fn not_modified_is_success_and_auth_failure_requests_registry_refresh() {
        let server = TestServer::new(&["a", "b"]).await;
        server.mode("a", FeedMode::NotModified);
        server.mode("b", FeedMode::Status(StatusCode::UNAUTHORIZED));
        let root = tempdir().unwrap();
        let service = RssService::open(root.path(), server.client()).unwrap();
        service.refresh_registry(1_000).await.unwrap();
        let summary = service.sync_due(2_000, 14, Arc::new(|_| {})).await.unwrap();
        assert_eq!(summary.source_succeeded, 1);
        assert_eq!(summary.source_failed, 1);
        assert!(summary.registry_refresh_requested);
        assert!(
            service
                .list_articles(&RssArticleQuery::default())
                .unwrap()
                .data
                .is_empty()
        );
    }

    #[test]
    fn failure_backoff_uses_one_two_four_eight_sixteen_and_thirty_minutes() {
        let expected_minutes = [1_i64, 2, 4, 8, 16, 30, 30];
        for (failures, minutes) in expected_minutes.into_iter().enumerate() {
            assert_eq!(
                failure_next_poll_at(1_000, failures as u32, None),
                1_000 + minutes * 60 * 1_000
            );
        }
        assert_eq!(
            failure_next_poll_at(1_000, 0, Some(5 * 60 * 1_000)),
            1_000 + 5 * 60 * 1_000
        );
    }
}

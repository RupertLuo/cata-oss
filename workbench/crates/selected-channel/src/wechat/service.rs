// Boundary: Selected Channel domain orchestration; owns bounded upstream work and local persistence coordination.
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard};

use reqwest::redirect::Policy;
use thiserror::Error;
use tokio::sync::Semaphore;

use super::content::{StagedContent, stage_download};
use crate::wechat::{
    ARTICLE_MAX_BYTES, ArticleError, ArticlePage, ArticleQuery, ArticleTransport, CatalogFetch,
    DownloadState, DownloadedArticleContent, FEED_READ_TIMEOUT, HubSubscriptionOrigin,
    LOCAL_ARTICLE_MAX_BYTES, ParsedWechatArticle, ReqwestArticleTransport, SearchCandidate,
    SearchSourceState, SelectedChannelStore, ServerError, StoreError, SubscribeRequest,
    SubscriptionOperationState, WechatArticle, WechatCatalog, WechatHubMembership,
    WechatHubMembershipList, WechatHubUnsubscribeResult, WechatNotificationPage,
    WechatNotificationSeen, WechatServerClient, WechatSubscriptionNotification,
    WechatSubscriptionOperation, WechatSubscriptionPollSchedule, parse_article_resource,
    valid_wechat_article_url,
};

#[path = "service/feed_refresh.rs"]
mod feed_refresh;
pub use feed_refresh::{RefreshObserver, device_poll_jitter_ms, feed_failure_backoff_ms};

const AVATAR_DISCOVERY_MAX_CONCURRENCY: usize = 4;

/// Whether account avatars may be fetched from the Selected Channel server.
///
/// The Hub now owns bounded 96px thumbnails. The Renderer asks only for visible accounts and this
/// service persists each response in the account-scoped disk cache.
const AVATAR_REMOTE_LOADING_ENABLED: bool = true;

/// Whether an account can offer an avatar at all, for callers that decide before requesting one.
pub fn avatar_available(avatar_url: &str) -> bool {
    AVATAR_REMOTE_LOADING_ENABLED && !avatar_url.is_empty()
}

/// Whether public account search may be used.
///
/// Off since 2026-08-27. Search belongs to the retired server generation: the Workbench has no entry
/// point for it — the catalog view's box filters accounts already loaded — and its last live caller
/// was the avatar discovery [`AVATAR_REMOTE_LOADING_ENABLED`] turned off. The current hub answers
/// `api/public/searchbiz` with 429 in any case. The implementation stays in tree behind this switch
/// because the capability is meant to be rebuilt rather than deleted.
const ACCOUNT_SEARCH_ENABLED: bool = false;

/// Whether the product may offer public account search, for callers that decide before asking.
pub fn account_search_available() -> bool {
    ACCOUNT_SEARCH_ENABLED
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct AvatarPrewarmSummary {
    pub attempted: usize,
    pub ready: usize,
    pub failed: usize,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WechatConversationReference {
    pub id: String,
    pub title: String,
    pub source: String,
    pub canonical_url: String,
}

#[derive(Clone)]
pub struct WechatService {
    store: Arc<Mutex<SelectedChannelStore>>,
    server: WechatServerClient,
    feed_client: reqwest::Client,
    article_transport: Arc<dyn ArticleTransport>,
    avatar_loading: Arc<Semaphore>,
    avatar_remote_loading: bool,
}

impl WechatService {
    pub fn open(root: impl AsRef<Path>, server: WechatServerClient) -> Result<Self, ServiceError> {
        let article_transport =
            Arc::new(ReqwestArticleTransport::new().map_err(|_| ServiceError::Unavailable)?);
        Self::open_with_article_transport(root, server, article_transport)
    }

    pub fn open_with_article_transport(
        root: impl AsRef<Path>,
        server: WechatServerClient,
        article_transport: Arc<dyn ArticleTransport>,
    ) -> Result<Self, ServiceError> {
        let feed_client = reqwest::Client::builder()
            .connect_timeout(FEED_READ_TIMEOUT)
            .timeout(FEED_READ_TIMEOUT)
            .redirect(Policy::none())
            .build()
            .map_err(|_| ServiceError::Unavailable)?;
        Ok(Self {
            store: Arc::new(Mutex::new(SelectedChannelStore::open(root)?)),
            server,
            feed_client,
            article_transport,
            avatar_loading: Arc::new(Semaphore::new(AVATAR_DISCOVERY_MAX_CONCURRENCY)),
            avatar_remote_loading: AVATAR_REMOTE_LOADING_ENABLED,
        })
    }

    /// Overrides whether this service may fetch avatars from the server.
    ///
    /// The product default is the constant; this exists so the avatar behaviour stays under test
    /// while the deployment that serves them is unavailable.
    pub fn with_avatar_remote_loading(mut self, enabled: bool) -> Self {
        self.avatar_remote_loading = enabled;
        self
    }

    pub async fn refresh_catalog(
        &self,
        product_account_id: &str,
    ) -> Result<WechatCatalog, ServiceError> {
        match self.server.catalog().await? {
            CatalogFetch::Updated(accounts) => {
                self.store()?
                    .merge_server_catalog(product_account_id, &accounts)?;
                self.reconcile_v2_sources(product_account_id).await
            }
            CatalogFetch::NotModified => self.read_catalog(product_account_id),
        }
    }

    pub async fn reconcile_v2_sources(
        &self,
        product_account_id: &str,
    ) -> Result<WechatCatalog, ServiceError> {
        let missing = self
            .store()?
            .list_accounts(product_account_id)?
            .into_iter()
            .filter(|account| account.subscribed && !account.server_present)
            .map(|account| SearchCandidate {
                fakeid: account.fakeid,
                nickname: account.nickname,
                alias: account.alias,
                avatar_url: account.avatar_url,
                source_state: SearchSourceState::UserAdded,
            })
            .collect::<Vec<_>>();
        for candidate in missing {
            let source = self.server.ensure_source(&candidate).await?;
            self.store()?
                .merge_user_source(product_account_id, &source)?;
        }
        Ok(self.store()?.read_catalog(product_account_id)?)
    }

    pub fn read_catalog(&self, product_account_id: &str) -> Result<WechatCatalog, ServiceError> {
        Ok(self.store()?.read_catalog(product_account_id)?)
    }

    pub async fn prewarm_account_avatars(
        &self,
        _product_account_id: &str,
    ) -> Result<AvatarPrewarmSummary, ServiceError> {
        // Never fan out across the full catalog at startup. Visible rows load lazily and the Core
        // cache makes subsequent views disk-only.
        Ok(AvatarPrewarmSummary::default())
    }

    pub async fn read_account_avatar(
        &self,
        product_account_id: &str,
        account_id: &str,
    ) -> Result<crate::wechat::RemoteImage, ServiceError> {
        let (_, _, _, source) = self
            .store()?
            .account_avatar_identity(product_account_id, account_id)?
            .ok_or(StoreError::NotFound)?;
        let root = self.store()?.root().to_path_buf();
        if !source.is_empty() {
            if let Some(image) = super::avatar_cache::read(&root, account_id, &source) {
                return Ok(image);
            }
            if super::avatar_cache::recent_miss(&root, account_id, &source) {
                return Err(StoreError::NotFound.into());
            }
        } else if super::avatar_cache::recent_miss(&root, account_id, "") {
            return Err(StoreError::NotFound.into());
        }
        // Anything already on disk is served above. Network loading stays lazy and bounded to
        // visible rows rather than fanning out across the catalog at startup.
        if !self.avatar_remote_loading {
            return Err(StoreError::NotFound.into());
        }
        let _permit = Arc::clone(&self.avatar_loading)
            .acquire_owned()
            .await
            .map_err(|_| ServiceError::Unavailable)?;
        let cached_source = self
            .store()?
            .account_avatar_source(product_account_id, account_id)?;
        if let Some(source) = cached_source {
            return self.load_and_cache_avatar(account_id, &source).await;
        }
        if super::avatar_cache::recent_miss(&root, account_id, "") {
            return Err(StoreError::NotFound.into());
        }
        let _ = super::avatar_cache::record_miss(&root, account_id, "");
        Err(StoreError::NotFound.into())
    }

    async fn load_and_cache_avatar(
        &self,
        account_id: &str,
        source: &str,
    ) -> Result<crate::wechat::RemoteImage, ServiceError> {
        let root = self.store()?.root().to_path_buf();
        if let Some(image) = super::avatar_cache::read(&root, account_id, source) {
            return Ok(image);
        }
        if super::avatar_cache::recent_miss(&root, account_id, source) {
            return Err(StoreError::NotFound.into());
        }
        let image = match self.server.read_avatar(source).await {
            Ok(image) => super::avatar_cache::prepare_thumbnail(image),
            Err(error @ ServerError::HttpStatus(404 | 503)) => {
                let _ = super::avatar_cache::record_miss(&root, account_id, source);
                return Err(error.into());
            }
            Err(error) => return Err(error.into()),
        };
        let _ = super::avatar_cache::write(&root, account_id, source, &image);
        Ok(image)
    }

    pub async fn read_search_candidate_avatar(
        &self,
        candidate: &SearchCandidate,
    ) -> Result<crate::wechat::RemoteImage, ServiceError> {
        if !self.avatar_remote_loading || candidate.avatar_url.is_empty() {
            return Err(ServiceError::Store(StoreError::NotFound));
        }
        Ok(self.server.read_avatar(&candidate.avatar_url).await?)
    }

    pub async fn search_new_account(
        &self,
        query: String,
    ) -> Result<Vec<SearchCandidate>, ServiceError> {
        Ok(self.server.search(&query).await?)
    }

    pub async fn subscribe(
        &self,
        product_account_id: &str,
        request: SubscribeRequest,
    ) -> Result<WechatCatalog, ServiceError> {
        let account_id = match request {
            SubscribeRequest::Catalog { account_id } => account_id,
            SubscribeRequest::Search { candidate } => {
                let source = self.server.ensure_source(&candidate).await?;
                let mut store = self.store()?;
                store.merge_user_source(product_account_id, &source)?;
                store
                    .account_id_by_fakeid(product_account_id, &source.fakeid)?
                    .ok_or(StoreError::NotFound)?
            }
            SubscribeRequest::ArticleLink { .. } => return Err(ServiceError::InvalidInput),
        };
        let mut store = self.store()?;
        store.set_subscription(product_account_id, &account_id, true, false)?;
        Ok(store.read_catalog(product_account_id)?)
    }

    pub async fn submit_article_link(
        &self,
        product_account_id: &str,
        account_epoch: u64,
        request_id: &str,
        article_url: &str,
    ) -> Result<WechatSubscriptionOperation, ServiceError> {
        Ok(self
            .server
            .submit_article_link(product_account_id, account_epoch, request_id, article_url)
            .await?)
    }

    pub async fn subscription_operation(
        &self,
        product_account_id: &str,
        account_epoch: u64,
        operation_id: &str,
    ) -> Result<WechatSubscriptionOperation, ServiceError> {
        Ok(self
            .server
            .subscription_operation(product_account_id, account_epoch, operation_id)
            .await?)
    }

    pub async fn cancel_subscription_operation(
        &self,
        product_account_id: &str,
        account_epoch: u64,
        operation_id: &str,
    ) -> Result<WechatSubscriptionOperation, ServiceError> {
        Ok(self
            .server
            .cancel_subscription_operation(product_account_id, account_epoch, operation_id)
            .await?)
    }

    pub async fn hub_memberships(
        &self,
        product_account_id: &str,
        account_epoch: u64,
    ) -> Result<WechatHubMembershipList, ServiceError> {
        Ok(self
            .server
            .hub_memberships(product_account_id, account_epoch)
            .await?)
    }

    pub async fn unsubscribe_hub_source(
        &self,
        product_account_id: &str,
        account_epoch: u64,
        request_id: &str,
        source_id: &str,
    ) -> Result<WechatHubUnsubscribeResult, ServiceError> {
        Ok(self
            .server
            .unsubscribe_hub_source(product_account_id, account_epoch, request_id, source_id)
            .await?)
    }

    pub async fn subscription_notifications(
        &self,
        product_account_id: &str,
        account_epoch: u64,
        after: Option<&str>,
        limit: usize,
    ) -> Result<WechatNotificationPage, ServiceError> {
        Ok(self
            .server
            .notifications(product_account_id, account_epoch, after, limit)
            .await?)
    }

    pub async fn mark_subscription_notification_seen(
        &self,
        product_account_id: &str,
        account_epoch: u64,
        notification_id: &str,
    ) -> Result<WechatNotificationSeen, ServiceError> {
        Ok(self
            .server
            .mark_notification_seen(product_account_id, account_epoch, notification_id)
            .await?)
    }

    pub fn persist_subscription_operation(
        &self,
        product_account_id: &str,
        account_epoch: u64,
        request_id: Option<&str>,
        operation: &WechatSubscriptionOperation,
    ) -> Result<(), ServiceError> {
        if let Some(source) = operation.source.as_ref() {
            self.server.validate_hub_feed_url(&source.feed_url)?;
        }
        self.store()?.upsert_subscription_operation(
            product_account_id,
            account_epoch,
            request_id,
            operation,
        )?;
        if operation.state == SubscriptionOperationState::Active
            && let Some(source) = operation.source.as_ref()
        {
            self.store()?.upsert_hub_membership(
                product_account_id,
                account_epoch,
                &WechatHubMembership {
                    source: source.clone(),
                    origin: HubSubscriptionOrigin::UserLink,
                    created_at_ms: operation.created_at_ms,
                },
                operation.quota,
            )?;
        }
        Ok(())
    }

    pub fn stored_subscription_operations(
        &self,
        product_account_id: &str,
        limit: usize,
    ) -> Result<Vec<WechatSubscriptionOperation>, ServiceError> {
        Ok(self
            .store()?
            .list_subscription_operations(product_account_id, limit)?)
    }

    pub fn stored_pending_subscription_operations(
        &self,
        product_account_id: &str,
        offset: usize,
        limit: usize,
    ) -> Result<Vec<WechatSubscriptionOperation>, ServiceError> {
        Ok(self
            .store()?
            .list_pending_subscription_operations(product_account_id, offset, limit)?)
    }

    pub fn stored_subscription_operation(
        &self,
        product_account_id: &str,
        operation_id: &str,
    ) -> Result<WechatSubscriptionOperation, ServiceError> {
        Ok(self
            .store()?
            .subscription_operation(product_account_id, operation_id)?)
    }

    pub fn stored_hub_memberships(
        &self,
        product_account_id: &str,
    ) -> Result<WechatHubMembershipList, ServiceError> {
        Ok(self.store()?.hub_memberships(product_account_id)?)
    }

    pub fn persist_hub_memberships(
        &self,
        product_account_id: &str,
        account_epoch: u64,
        memberships: &WechatHubMembershipList,
    ) -> Result<(), ServiceError> {
        for membership in &memberships.items {
            self.server
                .validate_hub_feed_url(&membership.source.feed_url)?;
        }
        self.store()?
            .replace_hub_memberships(product_account_id, account_epoch, memberships)?;
        Ok(())
    }

    pub fn apply_hub_unsubscribe(
        &self,
        product_account_id: &str,
        account_epoch: u64,
        result: &WechatHubUnsubscribeResult,
    ) -> Result<(), ServiceError> {
        self.store()?.apply_hub_unsubscribe(
            product_account_id,
            account_epoch,
            &result.source_id,
            result.quota,
        )?;
        Ok(())
    }

    pub fn stored_subscription_notifications(
        &self,
        product_account_id: &str,
        limit: usize,
    ) -> Result<Vec<WechatSubscriptionNotification>, ServiceError> {
        Ok(self
            .store()?
            .subscription_notifications(product_account_id, limit)?)
    }

    pub fn persist_subscription_notification(
        &self,
        product_account_id: &str,
        account_epoch: u64,
        notification: &WechatSubscriptionNotification,
    ) -> Result<bool, ServiceError> {
        if let Some(source) = notification.source.as_ref() {
            self.server.validate_hub_feed_url(&source.feed_url)?;
        }
        Ok(self.store()?.upsert_subscription_notification(
            product_account_id,
            account_epoch,
            notification,
        )?)
    }

    pub fn subscription_notification_cursor(
        &self,
        product_account_id: &str,
    ) -> Result<Option<String>, ServiceError> {
        Ok(self
            .store()?
            .subscription_notification_cursor(product_account_id)?)
    }

    pub fn persist_subscription_notification_cursor(
        &self,
        product_account_id: &str,
        account_epoch: u64,
        cursor: Option<&str>,
    ) -> Result<(), ServiceError> {
        self.store()?.set_subscription_notification_cursor(
            product_account_id,
            account_epoch,
            cursor,
        )?;
        Ok(())
    }

    pub fn subscription_poll_schedule(
        &self,
        product_account_id: &str,
    ) -> Result<Option<WechatSubscriptionPollSchedule>, ServiceError> {
        Ok(self
            .store()?
            .subscription_poll_schedule(product_account_id)?)
    }

    pub fn persist_subscription_poll_schedule(
        &self,
        product_account_id: &str,
        schedule: WechatSubscriptionPollSchedule,
    ) -> Result<(), ServiceError> {
        self.store()?
            .set_subscription_poll_schedule(product_account_id, schedule)?;
        Ok(())
    }

    pub fn persist_subscription_notification_seen(
        &self,
        product_account_id: &str,
        account_epoch: u64,
        seen: &WechatNotificationSeen,
    ) -> Result<(), ServiceError> {
        self.store()?.mark_subscription_notification_seen(
            product_account_id,
            account_epoch,
            &seen.notification_id,
            seen.seen_at_ms,
        )?;
        Ok(())
    }

    pub fn record_subscription_toast_receipt(
        &self,
        product_account_id: &str,
        account_epoch: u64,
        notification_id: &str,
        delivered_at_ms: i64,
    ) -> Result<bool, ServiceError> {
        Ok(self.store()?.record_subscription_toast_receipt(
            product_account_id,
            account_epoch,
            notification_id,
            delivered_at_ms,
        )?)
    }

    pub fn set_subscription(
        &self,
        product_account_id: &str,
        account_id: String,
        subscribed: bool,
        clear_history: bool,
    ) -> Result<WechatCatalog, ServiceError> {
        if subscribed && clear_history {
            return Err(ServiceError::InvalidInput);
        }
        let mut store = self.store()?;
        store.set_subscription(product_account_id, &account_id, subscribed, clear_history)?;
        Ok(store.read_catalog(product_account_id)?)
    }

    pub fn set_all_subscriptions(
        &self,
        product_account_id: &str,
        subscribed: bool,
        clear_history: bool,
    ) -> Result<WechatCatalog, ServiceError> {
        if subscribed && clear_history {
            return Err(ServiceError::InvalidInput);
        }
        let mut store = self.store()?;
        store.set_all_subscriptions(product_account_id, subscribed, clear_history)?;
        Ok(store.read_catalog(product_account_id)?)
    }

    pub fn create_category(
        &self,
        product_account_id: &str,
        display_name: String,
    ) -> Result<WechatCatalog, ServiceError> {
        let display_name = valid_category_name(display_name)?;
        let mut store = self.store()?;
        store.create_category(product_account_id, &display_name)?;
        Ok(store.read_catalog(product_account_id)?)
    }

    pub fn rename_category(
        &self,
        product_account_id: &str,
        category_id: String,
        display_name: String,
    ) -> Result<WechatCatalog, ServiceError> {
        let display_name = valid_category_name(display_name)?;
        let mut store = self.store()?;
        store.rename_category(product_account_id, &category_id, &display_name)?;
        Ok(store.read_catalog(product_account_id)?)
    }

    pub fn delete_category(
        &self,
        product_account_id: &str,
        category_id: String,
    ) -> Result<WechatCatalog, ServiceError> {
        let mut store = self.store()?;
        store.delete_category(product_account_id, &category_id)?;
        Ok(store.read_catalog(product_account_id)?)
    }

    pub fn reorder_categories(
        &self,
        product_account_id: &str,
        category_ids: Vec<String>,
    ) -> Result<WechatCatalog, ServiceError> {
        let mut store = self.store()?;
        store.reorder_categories(product_account_id, &category_ids)?;
        Ok(store.read_catalog(product_account_id)?)
    }

    pub fn assign_category(
        &self,
        product_account_id: &str,
        account_id: String,
        category_id: Option<String>,
        follow_server: bool,
    ) -> Result<WechatCatalog, ServiceError> {
        let mut store = self.store()?;
        match store.assign_category(
            product_account_id,
            &account_id,
            category_id.as_deref(),
            follow_server,
        ) {
            Ok(()) => {}
            Err(StoreError::InvalidMutation) => return Err(ServiceError::InvalidInput),
            Err(error) => return Err(error.into()),
        }
        Ok(store.read_catalog(product_account_id)?)
    }

    pub fn list_articles(
        &self,
        product_account_id: &str,
        query: &ArticleQuery,
    ) -> Result<ArticlePage, ServiceError> {
        Ok(self.store()?.list_articles(product_account_id, query)?)
    }

    pub fn find_subscribed_article_ids(
        &self,
        product_account_id: &str,
        matches: impl FnMut(&str) -> bool,
    ) -> Result<Vec<(String, String)>, ServiceError> {
        Ok(self
            .store()?
            .find_subscribed_article_ids(product_account_id, matches)?)
    }

    pub fn conversation_reference(
        &self,
        product_account_id: &str,
        article_id: &str,
    ) -> Result<WechatConversationReference, ServiceError> {
        valid_local_name(article_id)?;
        let store = self.store()?;
        let article = store.get_article(product_account_id, article_id)?;
        let (nickname, alias) = store
            .account_conversation_identity(product_account_id, &article.account_id)?
            .ok_or(StoreError::NotFound)?;
        let canonical_url = reqwest::Url::parse(&article.original_url)
            .map_err(|_| ServiceError::Article(ArticleError::InvalidContent))?;
        if !valid_wechat_article_url(&canonical_url) {
            return Err(ServiceError::Article(ArticleError::InvalidContent));
        }
        let title = article
            .title
            .filter(|title| !title.trim().is_empty())
            .unwrap_or_else(|| "公众号文章".to_owned());
        let source = [
            nickname.as_str(),
            alias.as_str(),
            article.account_id.as_str(),
        ]
        .into_iter()
        .find(|value| !value.trim().is_empty())
        .unwrap_or("公众号")
        .to_owned();
        Ok(WechatConversationReference {
            id: article.article_id,
            title,
            source,
            canonical_url: canonical_url.into(),
        })
    }

    pub fn export_for_home(
        &self,
        product_account_id: &str,
    ) -> Result<super::WechatHomeExport, ServiceError> {
        let (catalog, articles) = {
            let store = self.store()?;
            let catalog = store.read_catalog(product_account_id)?;
            let mut articles = Vec::new();
            let mut offset = 0;
            loop {
                let page = store.list_articles(
                    product_account_id,
                    &ArticleQuery {
                        offset,
                        limit: 200,
                        ..ArticleQuery::default()
                    },
                )?;
                articles.extend(page.data);
                let Some(next_offset) = page.next_offset else {
                    break;
                };
                offset = next_offset;
            }
            (catalog, articles)
        };
        let downloaded_content = articles
            .iter()
            .filter(|article| article.download_state == DownloadState::Downloaded)
            .map(|article| {
                self.read_content(product_account_id, &article.article_id)
                    .map(|content| super::WechatHomeContent {
                        article_id: article.article_id.clone(),
                        html: content.html,
                    })
            })
            .collect::<Result<Vec<_>, _>>()?;
        Ok(super::WechatHomeExport {
            categories: catalog.categories.iter().map(Into::into).collect(),
            accounts: catalog.accounts.iter().map(Into::into).collect(),
            articles: articles.iter().map(Into::into).collect(),
            downloaded_content,
        })
    }

    pub fn read_content(
        &self,
        product_account_id: &str,
        article_id: &str,
    ) -> Result<DownloadedArticleContent, ServiceError> {
        valid_local_name(article_id)?;
        let (article, root) = {
            let store = self.store()?;
            (
                store.get_article(product_account_id, article_id)?,
                store.root().to_path_buf(),
            )
        };
        if article.download_state != DownloadState::Downloaded {
            return Err(ServiceError::Store(StoreError::NotFound));
        }
        // The stored path is the authority. Rebuilding it from today's layout assumed every row had
        // been rewritten to `content/<article-id>/`, but the migration deliberately left migrated
        // rows pointing at `content/wechat/<article-id>/` and moved no files. One such article was
        // enough to fail this read, and the home export turns a single failure into
        // `selected_channel_home_context_unavailable` — which the UI shows as the entire channel
        // failing to load.
        let relative = article
            .html_path
            .as_deref()
            .ok_or(ServiceError::Article(ArticleError::Filesystem))?;
        let html_path = owned_content_path(&root, relative)?;
        let html = read_bounded_file(&html_path, LOCAL_ARTICLE_MAX_BYTES)?;
        let html = String::from_utf8(html)
            .map_err(|_| ServiceError::Article(ArticleError::InvalidContent))?;
        Ok(DownloadedArticleContent { html })
    }

    pub async fn retry_metadata(
        &self,
        product_account_id: &str,
        article_id: String,
    ) -> Result<WechatArticle, ServiceError> {
        let article = self.store()?.get_article(product_account_id, &article_id)?;
        let result = fetch_article_metadata(Arc::clone(&self.article_transport), article).await;
        match result {
            Ok(parsed) => Ok(self.store()?.record_metadata_success(
                product_account_id,
                &article_id,
                &parsed.metadata,
            )?),
            Err(error) => {
                self.store()?.record_metadata_failure(
                    product_account_id,
                    &article_id,
                    error.code(),
                )?;
                Err(ServiceError::Article(error))
            }
        }
    }

    pub async fn download_article(
        &self,
        product_account_id: &str,
        article_id: String,
    ) -> Result<WechatArticle, ServiceError> {
        let (article, root) = {
            let store = self.store()?;
            (
                store.get_article(product_account_id, &article_id)?,
                store.root().to_path_buf(),
            )
        };
        let original_url = reqwest::Url::parse(&article.original_url)
            .map_err(|_| ServiceError::Article(ArticleError::InvalidContent))?;
        if !valid_wechat_article_url(&original_url) {
            return Err(ServiceError::Article(ArticleError::InvalidContent));
        }
        let staged = stage_download(self.article_transport.as_ref(), &article, &root).await?;
        self.publish_download(product_account_id, &article, staged, &root)
    }

    fn store(&self) -> Result<MutexGuard<'_, SelectedChannelStore>, ServiceError> {
        self.store.lock().map_err(|_| ServiceError::Unavailable)
    }

    fn publish_download(
        &self,
        product_account_id: &str,
        article: &WechatArticle,
        staged: StagedContent,
        root: &Path,
    ) -> Result<WechatArticle, ServiceError> {
        let content_root = root.join("content");
        let final_path = content_root.join(&article.article_id);
        let backup_parent = content_root.join(".backup");
        std::fs::create_dir_all(&backup_parent)
            .map_err(|_| ServiceError::Article(ArticleError::Filesystem))?;
        let backup_path = backup_parent.join(random_token()?);
        let had_previous = final_path.exists();
        if had_previous {
            std::fs::rename(&final_path, &backup_path)
                .map_err(|_| ServiceError::Article(ArticleError::Filesystem))?;
        }
        if std::fs::rename(&staged.staging_path, &final_path).is_err() {
            if had_previous {
                let _ = std::fs::rename(&backup_path, &final_path);
            }
            return Err(ServiceError::Article(ArticleError::Filesystem));
        }

        let database_result = self.store()?.mark_downloaded(
            product_account_id,
            &article.article_id,
            &staged.metadata,
            &staged.html_relative_path,
            &staged.content_hash,
        );
        match database_result {
            Ok(updated) => {
                if had_previous {
                    let _ = std::fs::remove_dir_all(backup_path);
                }
                Ok(updated)
            }
            Err(error) => {
                let _ = std::fs::remove_dir_all(&final_path);
                if had_previous {
                    let _ = std::fs::rename(&backup_path, &final_path);
                }
                Err(ServiceError::Store(error))
            }
        }
    }

    pub fn claim_legacy_data(&self, product_account_id: &str) -> Result<usize, ServiceError> {
        Ok(self.store()?.claim_legacy_data(product_account_id)?)
    }
}

async fn fetch_article_metadata(
    transport: Arc<dyn ArticleTransport>,
    article: WechatArticle,
) -> Result<ParsedWechatArticle, ArticleError> {
    let url =
        reqwest::Url::parse(&article.original_url).map_err(|_| ArticleError::InvalidContent)?;
    if !valid_wechat_article_url(&url) {
        return Err(ArticleError::InvalidContent);
    }
    let resource = transport
        .fetch(url, ARTICLE_MAX_BYTES)
        .await
        .map_err(|_| ArticleError::Transport)?;
    parse_article_resource(resource)
}

fn random_token() -> Result<String, ServiceError> {
    let mut bytes = [0_u8; 16];
    getrandom::fill(&mut bytes).map_err(|_| ServiceError::Article(ArticleError::Filesystem))?;
    Ok(hex::encode(bytes))
}

fn valid_local_name(value: &str) -> Result<(), ServiceError> {
    if value.is_empty()
        || value.len() > 160
        || value.starts_with('.')
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
    {
        return Err(ServiceError::InvalidInput);
    }
    Ok(())
}

/// Resolves a stored article path against the app-owned content root and refuses anything that
/// leaves it.
///
/// The row is data this app wrote, but it is still data: an absolute path, a `..` segment or a
/// symlink pointing elsewhere would otherwise turn a stored string into an arbitrary file read.
/// Canonicalising both sides is what makes the symlink case fail too — comparing the unresolved
/// paths would let one through.
fn owned_content_path(root: &Path, relative: &str) -> Result<std::path::PathBuf, ServiceError> {
    let rejected = || ServiceError::Article(ArticleError::Filesystem);
    if relative.is_empty()
        || Path::new(relative).is_absolute()
        || relative
            .split(['/', '\\'])
            .any(|segment| matches!(segment, "" | "." | ".."))
    {
        return Err(rejected());
    }
    let content_root = root
        .join("content")
        .canonicalize()
        .map_err(|_| rejected())?;
    let resolved = root.join(relative).canonicalize().map_err(|_| rejected())?;
    if !resolved.starts_with(&content_root) {
        return Err(rejected());
    }
    Ok(resolved)
}

fn read_bounded_file(path: &Path, maximum_bytes: usize) -> Result<Vec<u8>, ServiceError> {
    let metadata =
        std::fs::metadata(path).map_err(|_| ServiceError::Article(ArticleError::Filesystem))?;
    if metadata.len() > maximum_bytes as u64 {
        return Err(ServiceError::Article(ArticleError::InvalidContent));
    }
    std::fs::read(path).map_err(|_| ServiceError::Article(ArticleError::Filesystem))
}

fn valid_category_name(value: String) -> Result<String, ServiceError> {
    let value = value.trim();
    if value.is_empty() || value.chars().count() > 80 || value.contains('\0') {
        return Err(ServiceError::InvalidInput);
    }
    Ok(value.to_owned())
}

#[derive(Debug, Error)]
pub enum ServiceError {
    #[error("selected channel storage failed")]
    Store(#[from] StoreError),
    #[error("{0}")]
    Server(#[from] ServerError),
    #[error("selected channel article failed")]
    Article(#[from] ArticleError),
    #[error("selected channel input is invalid")]
    InvalidInput,
    #[error("selected channel service is unavailable")]
    Unavailable,
}

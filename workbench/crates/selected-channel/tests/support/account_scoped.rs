//! Single-account adapters for pre-existing behavior tests. Multi-account behavior is covered by
//! `wechat_account_scope.rs`; these adapters keep the older tests focused on their original case.

use std::path::Path;
use std::sync::Arc;

use catalyst_selected_channel::wechat::*;

pub const PRODUCT_ACCOUNT_ID: &str = "selected-channel-test-product-account";

#[derive(Debug)]
pub struct SelectedChannelStore(catalyst_selected_channel::wechat::SelectedChannelStore);

impl SelectedChannelStore {
    pub fn open(root: impl AsRef<Path>) -> Result<Self, StoreError> {
        let mut store = catalyst_selected_channel::wechat::SelectedChannelStore::open(root)?;
        store.claim_legacy_data(PRODUCT_ACCOUNT_ID)?;
        Ok(Self(store))
    }

    pub fn list_categories(&self) -> Result<Vec<WechatCategory>, StoreError> {
        self.0.list_categories(PRODUCT_ACCOUNT_ID)
    }

    pub fn list_accounts(&self) -> Result<Vec<WechatAccount>, StoreError> {
        self.0.list_accounts(PRODUCT_ACCOUNT_ID)
    }

    pub fn read_catalog(&self) -> Result<WechatCatalog, StoreError> {
        self.0.read_catalog(PRODUCT_ACCOUNT_ID)
    }

    pub fn merge_server_catalog(&mut self, accounts: &[ServerAccount]) -> Result<(), StoreError> {
        self.0.merge_server_catalog(PRODUCT_ACCOUNT_ID, accounts)
    }

    pub fn merge_user_source(&mut self, account: &ServerAccount) -> Result<(), StoreError> {
        self.0.merge_user_source(PRODUCT_ACCOUNT_ID, account)
    }

    pub fn account_id_by_fakeid(&self, fakeid: &str) -> Result<Option<String>, StoreError> {
        self.0.account_id_by_fakeid(PRODUCT_ACCOUNT_ID, fakeid)
    }

    pub fn account_avatar_source(&self, account_id: &str) -> Result<Option<String>, StoreError> {
        self.0.account_avatar_source(PRODUCT_ACCOUNT_ID, account_id)
    }

    pub fn account_avatar_identity(
        &self,
        account_id: &str,
    ) -> Result<Option<(String, String, String, String)>, StoreError> {
        self.0
            .account_avatar_identity(PRODUCT_ACCOUNT_ID, account_id)
    }

    pub fn set_account_avatar_source(
        &mut self,
        account_id: &str,
        avatar_url: &str,
    ) -> Result<(), StoreError> {
        self.0
            .set_account_avatar_source(PRODUCT_ACCOUNT_ID, account_id, avatar_url)
    }

    pub fn create_category(&mut self, display_name: &str) -> Result<String, StoreError> {
        self.0.create_category(PRODUCT_ACCOUNT_ID, display_name)
    }

    pub fn rename_category(
        &mut self,
        category_id: &str,
        display_name: &str,
    ) -> Result<(), StoreError> {
        self.0
            .rename_category(PRODUCT_ACCOUNT_ID, category_id, display_name)
    }

    pub fn delete_category(&mut self, category_id: &str) -> Result<(), StoreError> {
        self.0.delete_category(PRODUCT_ACCOUNT_ID, category_id)
    }

    pub fn reorder_categories(&mut self, category_ids: &[String]) -> Result<(), StoreError> {
        self.0.reorder_categories(PRODUCT_ACCOUNT_ID, category_ids)
    }

    pub fn assign_category(
        &mut self,
        account_id: &str,
        category_id: Option<&str>,
        follow_server: bool,
    ) -> Result<(), StoreError> {
        self.0
            .assign_category(PRODUCT_ACCOUNT_ID, account_id, category_id, follow_server)
    }

    pub fn set_subscription(
        &mut self,
        account_id: &str,
        subscribed: bool,
        clear_history: bool,
    ) -> Result<(), StoreError> {
        self.0
            .set_subscription(PRODUCT_ACCOUNT_ID, account_id, subscribed, clear_history)
    }

    pub fn set_all_subscriptions(
        &mut self,
        subscribed: bool,
        clear_history: bool,
    ) -> Result<(), StoreError> {
        self.0
            .set_all_subscriptions(PRODUCT_ACCOUNT_ID, subscribed, clear_history)
    }

    pub fn subscribed_feed_sources(&self) -> Result<Vec<WechatFeedSource>, StoreError> {
        self.0.subscribed_feed_sources(PRODUCT_ACCOUNT_ID)
    }

    pub fn record_refresh_success(
        &mut self,
        account_id: &str,
        urls: &[reqwest::Url],
    ) -> Result<usize, StoreError> {
        self.0
            .record_refresh_success(PRODUCT_ACCOUNT_ID, account_id, urls)
    }

    pub fn record_refresh_failure(
        &mut self,
        account_id: &str,
        error_code: &str,
    ) -> Result<(), StoreError> {
        self.0
            .record_refresh_failure(PRODUCT_ACCOUNT_ID, account_id, error_code)
    }

    pub fn list_articles(&self, query: &ArticleQuery) -> Result<ArticlePage, StoreError> {
        self.0.list_articles(PRODUCT_ACCOUNT_ID, query)
    }

    pub fn get_article(&self, article_id: &str) -> Result<WechatArticle, StoreError> {
        self.0.get_article(PRODUCT_ACCOUNT_ID, article_id)
    }

    pub fn metadata_candidates(&self) -> Result<Vec<WechatArticle>, StoreError> {
        self.0.metadata_candidates(PRODUCT_ACCOUNT_ID)
    }

    pub fn record_metadata_success(
        &mut self,
        article_id: &str,
        metadata: &WechatArticleMetadata,
    ) -> Result<WechatArticle, StoreError> {
        self.0
            .record_metadata_success(PRODUCT_ACCOUNT_ID, article_id, metadata)
    }

    pub fn record_metadata_failure(
        &mut self,
        article_id: &str,
        error_code: &str,
    ) -> Result<WechatArticle, StoreError> {
        self.0
            .record_metadata_failure(PRODUCT_ACCOUNT_ID, article_id, error_code)
    }

    pub fn mark_downloaded(
        &mut self,
        article_id: &str,
        metadata: &WechatArticleMetadata,
        html_path: &str,
        content_hash: &str,
    ) -> Result<WechatArticle, StoreError> {
        self.0.mark_downloaded(
            PRODUCT_ACCOUNT_ID,
            article_id,
            metadata,
            html_path,
            content_hash,
        )
    }

    pub fn latest_article_url(&self, account_id: &str) -> Result<Option<String>, StoreError> {
        self.0.latest_article_url(PRODUCT_ACCOUNT_ID, account_id)
    }

    pub fn feed_sync_state(&self, account_id: &str) -> Result<FeedSyncState, StoreError> {
        self.0.feed_sync_state(PRODUCT_ACCOUNT_ID, account_id)
    }

    pub fn save_feed_failure(
        &mut self,
        account_id: &str,
        code: &str,
        next_due_at_ms: i64,
    ) -> Result<i64, StoreError> {
        self.0
            .save_feed_failure(PRODUCT_ACCOUNT_ID, account_id, code, next_due_at_ms)
    }

    pub fn save_feed_success(&mut self, commit: &FeedCommit) -> Result<usize, StoreError> {
        self.0.save_feed_success(PRODUCT_ACCOUNT_ID, commit)
    }

    pub fn save_feed_not_modified(
        &mut self,
        account_id: &str,
        http: &FeedHttpState,
        next_due_at_ms: i64,
    ) -> Result<(), StoreError> {
        self.0
            .save_feed_not_modified(PRODUCT_ACCOUNT_ID, account_id, http, next_due_at_ms)
    }

    pub fn try_acquire_poll_lease(
        &mut self,
        holder: &str,
        now_ms: i64,
        expires_at_ms: i64,
    ) -> Result<bool, StoreError> {
        self.0
            .try_acquire_poll_lease(PRODUCT_ACCOUNT_ID, holder, now_ms, expires_at_ms)
    }

    pub fn release_poll_lease(&mut self, holder: &str) -> Result<(), StoreError> {
        self.0.release_poll_lease(PRODUCT_ACCOUNT_ID, holder)
    }
}

impl std::ops::Deref for SelectedChannelStore {
    type Target = catalyst_selected_channel::wechat::SelectedChannelStore;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl std::ops::DerefMut for SelectedChannelStore {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.0
    }
}

#[derive(Clone)]
pub struct WechatService(catalyst_selected_channel::wechat::WechatService);

impl WechatService {
    pub fn open(root: impl AsRef<Path>, server: WechatServerClient) -> Result<Self, ServiceError> {
        let service = catalyst_selected_channel::wechat::WechatService::open(root, server)?;
        service.claim_legacy_data(PRODUCT_ACCOUNT_ID)?;
        Ok(Self(service))
    }

    pub fn open_with_article_transport(
        root: impl AsRef<Path>,
        server: WechatServerClient,
        article_transport: Arc<dyn ArticleTransport>,
    ) -> Result<Self, ServiceError> {
        let service =
            catalyst_selected_channel::wechat::WechatService::open_with_article_transport(
                root,
                server,
                article_transport,
            )?;
        service.claim_legacy_data(PRODUCT_ACCOUNT_ID)?;
        Ok(Self(service))
    }

    pub async fn refresh_catalog(&self) -> Result<WechatCatalog, ServiceError> {
        self.0.refresh_catalog(PRODUCT_ACCOUNT_ID).await
    }

    pub async fn reconcile_v2_sources(&self) -> Result<WechatCatalog, ServiceError> {
        self.0.reconcile_v2_sources(PRODUCT_ACCOUNT_ID).await
    }

    pub fn read_catalog(&self) -> Result<WechatCatalog, ServiceError> {
        self.0.read_catalog(PRODUCT_ACCOUNT_ID)
    }

    pub fn with_avatar_remote_loading(self, enabled: bool) -> Self {
        Self(self.0.with_avatar_remote_loading(enabled))
    }

    pub async fn prewarm_account_avatars(&self) -> Result<AvatarPrewarmSummary, ServiceError> {
        self.0.prewarm_account_avatars(PRODUCT_ACCOUNT_ID).await
    }

    pub async fn read_account_avatar(&self, account_id: &str) -> Result<RemoteImage, ServiceError> {
        self.0
            .read_account_avatar(PRODUCT_ACCOUNT_ID, account_id)
            .await
    }

    pub async fn subscribe(
        &self,
        request: SubscribeRequest,
    ) -> Result<WechatCatalog, ServiceError> {
        self.0.subscribe(PRODUCT_ACCOUNT_ID, request).await
    }

    pub fn set_subscription(
        &self,
        account_id: String,
        subscribed: bool,
        clear_history: bool,
    ) -> Result<WechatCatalog, ServiceError> {
        self.0
            .set_subscription(PRODUCT_ACCOUNT_ID, account_id, subscribed, clear_history)
    }

    pub fn set_all_subscriptions(
        &self,
        subscribed: bool,
        clear_history: bool,
    ) -> Result<WechatCatalog, ServiceError> {
        self.0
            .set_all_subscriptions(PRODUCT_ACCOUNT_ID, subscribed, clear_history)
    }

    pub fn create_category(&self, display_name: String) -> Result<WechatCatalog, ServiceError> {
        self.0.create_category(PRODUCT_ACCOUNT_ID, display_name)
    }

    pub fn rename_category(
        &self,
        category_id: String,
        display_name: String,
    ) -> Result<WechatCatalog, ServiceError> {
        self.0
            .rename_category(PRODUCT_ACCOUNT_ID, category_id, display_name)
    }

    pub fn delete_category(&self, category_id: String) -> Result<WechatCatalog, ServiceError> {
        self.0.delete_category(PRODUCT_ACCOUNT_ID, category_id)
    }

    pub fn reorder_categories(
        &self,
        category_ids: Vec<String>,
    ) -> Result<WechatCatalog, ServiceError> {
        self.0.reorder_categories(PRODUCT_ACCOUNT_ID, category_ids)
    }

    pub fn assign_category(
        &self,
        account_id: String,
        category_id: Option<String>,
        follow_server: bool,
    ) -> Result<WechatCatalog, ServiceError> {
        self.0
            .assign_category(PRODUCT_ACCOUNT_ID, account_id, category_id, follow_server)
    }

    pub fn list_articles(&self, query: &ArticleQuery) -> Result<ArticlePage, ServiceError> {
        self.0.list_articles(PRODUCT_ACCOUNT_ID, query)
    }

    pub fn conversation_reference(
        &self,
        article_id: &str,
    ) -> Result<WechatConversationReference, ServiceError> {
        self.0
            .conversation_reference(PRODUCT_ACCOUNT_ID, article_id)
    }

    pub fn export_for_home(&self) -> Result<WechatHomeExport, ServiceError> {
        self.0.export_for_home(PRODUCT_ACCOUNT_ID)
    }

    pub fn read_content(&self, article_id: &str) -> Result<DownloadedArticleContent, ServiceError> {
        self.0.read_content(PRODUCT_ACCOUNT_ID, article_id)
    }

    pub async fn retry_metadata(&self, article_id: String) -> Result<WechatArticle, ServiceError> {
        self.0.retry_metadata(PRODUCT_ACCOUNT_ID, article_id).await
    }

    pub async fn download_article(
        &self,
        article_id: String,
    ) -> Result<WechatArticle, ServiceError> {
        self.0
            .download_article(PRODUCT_ACCOUNT_ID, article_id)
            .await
    }

    pub async fn refresh_articles(&self) -> Result<RefreshSummary, ServiceError> {
        self.0.refresh_articles(PRODUCT_ACCOUNT_ID).await
    }

    pub async fn refresh_articles_with_observer(
        &self,
        observer: RefreshObserver,
    ) -> Result<RefreshSummary, ServiceError> {
        self.0
            .refresh_articles_with_observer(PRODUCT_ACCOUNT_ID, observer)
            .await
    }

    pub async fn refresh_due_articles_with_observer(
        &self,
        observer: RefreshObserver,
        now_ms: i64,
        device_seed: &str,
    ) -> Result<RefreshSummary, ServiceError> {
        self.0
            .refresh_due_articles_with_observer(PRODUCT_ACCOUNT_ID, observer, now_ms, device_seed)
            .await
    }

    pub fn has_due_article_refresh(&self, now_ms: i64) -> Result<bool, ServiceError> {
        self.0.has_due_article_refresh(PRODUCT_ACCOUNT_ID, now_ms)
    }

    pub fn try_acquire_poll_lease(
        &self,
        holder: &str,
        now_ms: i64,
        expires_at_ms: i64,
    ) -> Result<bool, ServiceError> {
        self.0
            .try_acquire_poll_lease(PRODUCT_ACCOUNT_ID, holder, now_ms, expires_at_ms)
    }

    pub fn release_poll_lease(&self, holder: &str) -> Result<(), ServiceError> {
        self.0.release_poll_lease(PRODUCT_ACCOUNT_ID, holder)
    }
}

impl std::ops::Deref for WechatService {
    type Target = catalyst_selected_channel::wechat::WechatService;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

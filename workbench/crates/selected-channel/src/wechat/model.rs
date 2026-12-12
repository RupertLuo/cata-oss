#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CategoryOrigin {
    Server,
    User,
    System,
}

impl CategoryOrigin {
    pub(crate) fn from_storage(value: &str) -> Option<Self> {
        match value {
            "server" => Some(Self::Server),
            "user" => Some(Self::User),
            "system" => Some(Self::System),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WechatCategory {
    pub category_id: String,
    pub server_category_id: Option<i64>,
    pub server_name: Option<String>,
    pub display_name: String,
    pub origin: CategoryOrigin,
    pub server_sort_order: Option<i64>,
    pub local_sort_order: i64,
    pub hidden: bool,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StoredFailureSnapshot {
    pub version: u8,
    pub code: String,
    pub occurred_at_ms: i64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WechatAccount {
    pub account_id: String,
    pub fakeid: String,
    pub nickname: String,
    pub alias: String,
    pub avatar_url: String,
    pub discovery_url: Option<String>,
    pub server_category_id: Option<i64>,
    pub category_id: String,
    pub category_assignment: CategoryAssignment,
    pub subscribed: bool,
    pub server_present: bool,
    pub sync_state: AccountSyncState,
    pub source_nickname: Option<String>,
    pub source_username: Option<String>,
    pub source_alias: Option<String>,
    pub last_update_attempt_at_ms: Option<i64>,
    pub last_update_success_at_ms: Option<i64>,
    pub last_update_error: Option<String>,
    pub failure: Option<StoredFailureSnapshot>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AccountSyncState {
    WaitingFirstSync,
    Current,
    CatchingUp,
    Retrying,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CategoryAssignment {
    Server,
    User,
}

impl CategoryAssignment {
    pub(crate) fn from_storage(value: &str) -> Option<Self> {
        match value {
            "server" => Some(Self::Server),
            "user" => Some(Self::User),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WechatCatalog {
    pub categories: Vec<WechatCategory>,
    pub accounts: Vec<WechatAccount>,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum ArticleSort {
    #[default]
    PublishedNewest,
    PublishedOldest,
    DiscoveredNewest,
    DiscoveredOldest,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ArticleQuery {
    pub category_id: Option<String>,
    pub account_id: Option<String>,
    pub download_state: Option<DownloadState>,
    pub sort: ArticleSort,
    pub offset: usize,
    pub limit: usize,
}

impl Default for ArticleQuery {
    fn default() -> Self {
        Self {
            category_id: None,
            account_id: None,
            download_state: None,
            sort: ArticleSort::default(),
            offset: 0,
            limit: 50,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ArticlePage {
    pub data: Vec<WechatArticle>,
    pub next_offset: Option<usize>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WechatArticleMetadata {
    pub title: String,
    pub summary: Option<String>,
    pub author_name: Option<String>,
    pub cover_url: Option<String>,
    pub published_at_ms: Option<i64>,
    pub original_published_at_ms: Option<i64>,
    pub is_original: Option<bool>,
    pub source_biz: Option<String>,
    pub source_mid: Option<String>,
    pub source_idx: Option<i64>,
    pub source_sn: Option<String>,
    pub source_nickname: Option<String>,
    pub source_username: Option<String>,
    pub source_alias: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WechatArticle {
    pub article_id: String,
    pub account_id: String,
    /// Read-time source projection, including Hub accounts hidden from the preset catalog.
    pub account_name: String,
    pub original_url: String,
    pub title: Option<String>,
    pub summary: Option<String>,
    pub author_name: Option<String>,
    pub cover_url: Option<String>,
    pub published_at_ms: Option<i64>,
    pub original_published_at_ms: Option<i64>,
    pub is_original: Option<bool>,
    pub source_biz: Option<String>,
    pub source_mid: Option<String>,
    pub source_idx: Option<i64>,
    pub source_sn: Option<String>,
    pub metadata_parsed_at_ms: Option<i64>,
    pub discovered_at_ms: i64,
    pub parse_status: ParseStatus,
    pub parse_error: Option<String>,
    pub download_state: DownloadState,
    pub html_path: Option<String>,
    pub content_hash: Option<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ParseStatus {
    Pending,
    Ready,
    Failed,
}

impl ParseStatus {
    pub(crate) fn from_storage(value: &str) -> Option<Self> {
        match value {
            "pending" => Some(Self::Pending),
            "ready" => Some(Self::Ready),
            "failed" => Some(Self::Failed),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DownloadState {
    NotDownloaded,
    Downloaded,
}

impl DownloadState {
    pub(crate) fn from_storage(value: &str) -> Option<Self> {
        match value {
            "not_downloaded" => Some(Self::NotDownloaded),
            "downloaded" => Some(Self::Downloaded),
            _ => None,
        }
    }

    pub(crate) fn as_storage(self) -> &'static str {
        match self {
            Self::NotDownloaded => "not_downloaded",
            Self::Downloaded => "downloaded",
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DownloadedArticleContent {
    pub html: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RemoteImage {
    pub bytes: Vec<u8>,
    pub content_type: &'static str,
}

#[derive(Clone, Eq, PartialEq)]
pub struct WechatFeedSource {
    pub account_id: String,
    pub discovery_url: String,
}

impl std::fmt::Debug for WechatFeedSource {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("WechatFeedSource")
            .field("account_id", &self.account_id)
            .field("discovery_url", &"[REDACTED]")
            .finish()
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Continuity {
    Unknown,
    Complete,
    Unproven,
}

impl Continuity {
    pub(crate) fn from_storage(value: &str) -> Option<Self> {
        match value {
            "unknown" => Some(Self::Unknown),
            "complete" => Some(Self::Complete),
            "unproven" => Some(Self::Unproven),
            _ => None,
        }
    }

    pub(crate) fn as_storage(self) -> &'static str {
        match self {
            Self::Unknown => "unknown",
            Self::Complete => "complete",
            Self::Unproven => "unproven",
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FeedSyncState {
    pub account_id: String,
    pub etag: Option<String>,
    pub last_modified: Option<String>,
    pub cache_until_ms: Option<i64>,
    pub last_checked_at_ms: Option<i64>,
    pub last_success_at_ms: Option<i64>,
    pub next_due_at_ms: Option<i64>,
    pub head_guid: Option<String>,
    pub archive_cursor: Option<String>,
    pub initial_sync_complete: bool,
    pub continuity: Continuity,
    pub consecutive_errors: i64,
    pub last_error: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FeedItem {
    pub guid: String,
    pub original_url: reqwest::Url,
    pub title: String,
    pub summary: Option<String>,
    pub author_name: Option<String>,
    pub cover_url: Option<String>,
    pub published_at_ms: Option<i64>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ParsedFeed {
    pub items: Vec<FeedItem>,
    pub older_archive_url: Option<reqwest::Url>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FeedHttpState {
    pub etag: Option<String>,
    pub last_modified: Option<String>,
    pub cache_until_ms: Option<i64>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FeedCommit {
    pub account_id: String,
    pub items: Vec<FeedItem>,
    pub http: FeedHttpState,
    pub head_guid: Option<String>,
    pub archive_cursor: Option<String>,
    pub continuity: Continuity,
    pub next_due_at_ms: i64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum FeedSyncOutcome {
    NotModified(FeedHttpState),
    Updated(FeedCommit),
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RefreshSummary {
    pub account_total: usize,
    pub account_succeeded: usize,
    pub account_failed: usize,
    pub article_discovered: usize,
    pub results: Vec<AccountRefreshResult>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RefreshPhase {
    Feeds,
    Metadata,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RefreshProgress {
    pub phase: RefreshPhase,
    pub completed: usize,
    pub total: usize,
    pub account_succeeded: usize,
    pub account_failed: usize,
    pub article_discovered: usize,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AccountRefreshResult {
    pub account_id: String,
    pub succeeded: bool,
    pub article_discovered: usize,
    pub error_code: Option<String>,
    pub failure_occurred_at_ms: Option<i64>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ServerAccount {
    pub fakeid: String,
    pub nickname: String,
    pub alias: String,
    pub avatar_url: String,
    pub server_category_id: Option<i64>,
    pub server_category_name: Option<String>,
    pub discovery_url: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SearchCandidate {
    pub fakeid: String,
    pub nickname: String,
    pub alias: String,
    pub avatar_url: String,
    pub source_state: SearchSourceState,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SearchSourceState {
    Preset,
    UserAdded,
    New,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum CatalogFetch {
    Updated(Vec<ServerAccount>),
    NotModified,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum SubscribeRequest {
    Catalog {
        account_id: String,
    },
    Search {
        candidate: SearchCandidate,
    },
    ArticleLink {
        article_url: String,
        request_id: String,
        account_epoch: u64,
    },
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SubscriptionOperationState {
    Queued,
    Resolving,
    Following,
    Active,
    Failed,
    Cancelled,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum HubSourceState {
    Provisioning,
    Active,
    Dormant,
    Failed,
    Quarantined,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum HubSubscriptionOrigin {
    Preset,
    UserLink,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum HubNotificationEventType {
    SubscriptionSucceeded,
    SubscriptionFailed,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum HubErrorCode {
    SubscriptionQuotaExceeded,
    IdempotencyConflict,
    InvalidWechatArticleLink,
    QueuePaused,
    DeviceUnavailable,
    SourceIdentityConflict,
    RateLimited,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HubErrorResource {
    pub code: HubErrorCode,
    pub message: String,
    pub retryable: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct WechatSubscriptionQuota {
    pub used: u16,
    pub limit: u16,
}

#[derive(Clone, Eq, PartialEq)]
pub struct WechatHubSource {
    pub source_id: String,
    pub display_name: String,
    pub state: HubSourceState,
    /// Private discovery URL used by the native feed reader. Never expose it to the renderer.
    pub(crate) feed_url: String,
}

impl std::fmt::Debug for WechatHubSource {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("WechatHubSource")
            .field("source_id", &self.source_id)
            .field("display_name", &self.display_name)
            .field("state", &self.state)
            .field("feed_url", &"[REDACTED]")
            .finish()
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WechatSubscriptionOperation {
    pub operation_id: String,
    pub state: SubscriptionOperationState,
    pub source: Option<WechatHubSource>,
    pub quota: WechatSubscriptionQuota,
    pub message: String,
    pub retry_after_seconds: Option<u16>,
    pub error: Option<HubErrorResource>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WechatHubMembership {
    pub source: WechatHubSource,
    pub origin: HubSubscriptionOrigin,
    pub created_at_ms: i64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WechatHubMembershipList {
    pub items: Vec<WechatHubMembership>,
    pub quota: WechatSubscriptionQuota,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WechatHubUnsubscribeResult {
    pub source_id: String,
    pub quota: WechatSubscriptionQuota,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WechatSubscriptionNotification {
    pub notification_id: String,
    pub operation_id: String,
    pub event_type: HubNotificationEventType,
    pub title: String,
    pub message: String,
    pub source: Option<WechatHubSource>,
    pub error: Option<HubErrorResource>,
    pub created_at_ms: i64,
    pub seen_at_ms: Option<i64>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WechatNotificationPage {
    pub items: Vec<WechatSubscriptionNotification>,
    pub next_cursor: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WechatNotificationSeen {
    pub notification_id: String,
    pub seen_at_ms: i64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct WechatSubscriptionPollSchedule {
    pub account_epoch: u64,
    pub next_poll_at_ms: i64,
    pub interval_seconds: u16,
    pub consecutive_failures: u32,
    pub updated_at_ms: i64,
}

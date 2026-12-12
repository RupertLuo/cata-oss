use std::fmt;

#[derive(Clone, Copy, Debug, serde::Deserialize, Eq, PartialEq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum RssSourceGroup {
    China,
    Global,
}

impl RssSourceGroup {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::China => "CHINA",
            Self::Global => "GLOBAL",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "CHINA" => Some(Self::China),
            "GLOBAL" => Some(Self::Global),
            _ => None,
        }
    }
}

#[derive(Clone, Eq, PartialEq)]
pub struct RssRegistrySource {
    pub source_id: String,
    pub name: String,
    pub category: String,
    pub source_group: RssSourceGroup,
    pub sort_order: i64,
    pub feed_url: reqwest::Url,
}

impl fmt::Debug for RssRegistrySource {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("RssRegistrySource")
            .field("source_id", &self.source_id)
            .field("name", &self.name)
            .field("category", &self.category)
            .field("source_group", &self.source_group)
            .field("sort_order", &self.sort_order)
            .field("feed_url", &"[redacted]")
            .finish()
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RssRegistry {
    pub sources: Vec<RssRegistrySource>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RssCategory {
    pub category: String,
    pub sort_order: i64,
    pub source_count: usize,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StoredFailureSnapshot {
    pub version: u8,
    pub code: String,
    pub occurred_at_ms: i64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RssSource {
    pub source_id: String,
    pub name: String,
    pub category: String,
    pub source_group: Option<RssSourceGroup>,
    pub sort_order: i64,
    pub active: bool,
    pub last_success_at_ms: Option<i64>,
    pub last_error_code: Option<String>,
    pub failure: Option<StoredFailureSnapshot>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RssCatalog {
    pub categories: Vec<RssCategory>,
    pub sources: Vec<RssSource>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RssArticle {
    pub article_id: String,
    pub source_id: String,
    pub source_name: String,
    pub category: String,
    pub original_url: String,
    pub title: String,
    pub author: Option<String>,
    pub published_at_ms: Option<i64>,
    pub first_seen_at_ms: i64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RssArticleQuery {
    pub source_group: Option<RssSourceGroup>,
    pub category: Option<String>,
    pub offset: usize,
    pub limit: usize,
}

impl Default for RssArticleQuery {
    fn default() -> Self {
        Self {
            source_group: None,
            category: None,
            offset: 0,
            limit: 50,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RssArticlePage {
    pub data: Vec<RssArticle>,
    pub next_offset: Option<usize>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RssSourceMetadata {
    pub source_id: String,
    pub name: String,
    pub category: String,
    pub source_group: RssSourceGroup,
    pub sort_order: i64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RssDueSource {
    pub source_id: String,
    pub etag: Option<String>,
    pub last_modified: Option<String>,
    pub consecutive_failures: u32,
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct RssHttpValidators {
    pub etag: Option<String>,
    pub last_modified: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RssFeedItem {
    pub guid: Option<String>,
    pub original_url: String,
    pub title: String,
    pub author: Option<String>,
    pub published_at_ms: Option<i64>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RssFeedCommit {
    pub source_id: String,
    pub validators: RssHttpValidators,
    pub items: Vec<RssFeedItem>,
    pub now_ms: i64,
    pub next_poll_at_ms: i64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum RssFeedFetch {
    NotModified {
        validators: RssHttpValidators,
    },
    Updated {
        validators: RssHttpValidators,
        items: Vec<RssFeedItem>,
    },
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RssFeedFailure {
    pub code: &'static str,
    pub retry_after_ms: Option<i64>,
    pub refresh_registry: bool,
}

#[derive(Clone, Debug, Eq, thiserror::Error, PartialEq)]
pub enum RssError {
    #[error("rss migration blocked because backup failed")]
    MigrationBlocked,
    #[error("rss schema is newer than supported: {0}")]
    SchemaTooNew(i64),
    #[error("rss configuration is invalid")]
    InvalidConfiguration,
    #[error("rss registry request failed")]
    RegistryTransport,
    #[error("rss registry response is invalid")]
    InvalidRegistry,
    #[error("rss feed request failed")]
    FeedTransport,
    #[error("rss feed response is invalid")]
    InvalidFeed,
    #[error("rss response is too large")]
    ResponseTooLarge,
    #[error("rss local storage failed")]
    Storage,
}

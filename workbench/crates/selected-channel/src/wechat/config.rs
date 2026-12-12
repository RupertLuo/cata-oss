use std::time::Duration;

pub const SERVER_READ_TIMEOUT: Duration = Duration::from_secs(10);
pub const SERVER_SUBSCRIBE_TIMEOUT: Duration = Duration::from_secs(15);
pub const SERVER_JSON_MAX_BYTES: usize = 2 * 1024 * 1024;
pub const AVATAR_MAX_BYTES: usize = 2 * 1024 * 1024;
pub const FEED_READ_TIMEOUT: Duration = Duration::from_secs(20);
pub const FEED_MAX_BYTES: usize = 2 * 1024 * 1024;
pub const FEED_MAX_CONCURRENCY: usize = 4;
pub const WECHAT_RSS_LIMIT: u8 = 50;
pub const ARTICLE_READ_TIMEOUT: Duration = Duration::from_secs(20);
pub const ARTICLE_MAX_BYTES: usize = 8 * 1024 * 1024;
pub const ARTICLE_MAX_CONCURRENCY: usize = 4;
pub const ASSET_MAX_BYTES: usize = 20 * 1024 * 1024;
pub const ARTICLE_ASSETS_TOTAL_MAX_BYTES: usize = 100 * 1024 * 1024;
pub const LOCAL_ARTICLE_MAX_BYTES: usize = 16 * 1024 * 1024;

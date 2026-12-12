use std::path::PathBuf;

use crate::followed_companies::FollowedCompaniesHomeExport;
use crate::rss::RssHomeExport;
use crate::wechat::WechatHomeExport;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HomeConversationRegistration {
    pub thread_id: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingHomeTurn {
    pub client_request_id: String,
    pub runtime_client_request_id: String,
    pub account_id: String,
    pub account_epoch: u64,
    pub thread_id: String,
    pub snapshot_digest: String,
}

#[derive(Clone, Debug)]
pub struct HomeContextExport {
    pub wechat: WechatHomeExport,
    pub followed_companies: FollowedCompaniesHomeExport,
    pub rss: RssHomeExport,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HomeSnapshot {
    pub digest: String,
    pub root: PathBuf,
    pub files: Vec<PathBuf>,
}

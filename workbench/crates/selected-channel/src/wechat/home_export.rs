use serde::Serialize;

use super::{DownloadState, WechatAccount, WechatArticle, WechatCategory};

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WechatHomeExport {
    pub categories: Vec<WechatHomeCategory>,
    pub accounts: Vec<WechatHomeAccount>,
    pub articles: Vec<WechatHomeArticle>,
    pub downloaded_content: Vec<WechatHomeContent>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WechatHomeCategory {
    pub category_id: String,
    pub display_name: String,
    pub hidden: bool,
    pub sort_order: i64,
}

impl From<&WechatCategory> for WechatHomeCategory {
    fn from(value: &WechatCategory) -> Self {
        Self {
            category_id: value.category_id.clone(),
            display_name: value.display_name.clone(),
            hidden: value.hidden,
            sort_order: value.local_sort_order,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WechatHomeAccount {
    pub account_id: String,
    pub nickname: String,
    pub alias: String,
    pub category_id: String,
    pub subscribed: bool,
    pub discovery_url: Option<String>,
}

impl From<&WechatAccount> for WechatHomeAccount {
    fn from(value: &WechatAccount) -> Self {
        Self {
            account_id: value.account_id.clone(),
            nickname: value.nickname.clone(),
            alias: value.alias.clone(),
            category_id: value.category_id.clone(),
            subscribed: value.subscribed,
            discovery_url: value.discovery_url.clone(),
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WechatHomeArticle {
    pub article_id: String,
    pub account_id: String,
    pub original_url: String,
    pub title: Option<String>,
    pub summary: Option<String>,
    pub author_name: Option<String>,
    pub published_at_ms: Option<i64>,
    pub discovered_at_ms: i64,
    pub downloaded: bool,
}

impl From<&WechatArticle> for WechatHomeArticle {
    fn from(value: &WechatArticle) -> Self {
        Self {
            article_id: value.article_id.clone(),
            account_id: value.account_id.clone(),
            original_url: value.original_url.clone(),
            title: value.title.clone(),
            summary: value.summary.clone(),
            author_name: value.author_name.clone(),
            published_at_ms: value.published_at_ms,
            discovered_at_ms: value.discovered_at_ms,
            downloaded: value.download_state == DownloadState::Downloaded,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WechatHomeContent {
    pub article_id: String,
    pub html: String,
}

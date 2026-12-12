use serde::Serialize;

use super::{RssArticle, RssSource};

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RssHomeExport {
    pub sources: Vec<RssHomeSource>,
    pub articles: Vec<RssHomeArticle>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RssHomeSource {
    pub source_id: String,
    pub name: String,
    pub category: String,
    pub sort_order: i64,
    pub active: bool,
}

impl From<&RssSource> for RssHomeSource {
    fn from(value: &RssSource) -> Self {
        Self {
            source_id: value.source_id.clone(),
            name: value.name.clone(),
            category: value.category.clone(),
            sort_order: value.sort_order,
            active: value.active,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RssHomeArticle {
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

impl From<&RssArticle> for RssHomeArticle {
    fn from(value: &RssArticle) -> Self {
        Self {
            article_id: value.article_id.clone(),
            source_id: value.source_id.clone(),
            source_name: value.source_name.clone(),
            category: value.category.clone(),
            original_url: value.original_url.clone(),
            title: value.title.clone(),
            author: value.author.clone(),
            published_at_ms: value.published_at_ms,
            first_seen_at_ms: value.first_seen_at_ms,
        }
    }
}

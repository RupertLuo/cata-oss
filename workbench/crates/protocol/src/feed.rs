//! Bounded, tool-free event analysis over caller-supplied source material.
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct FeedAnalyzeParams {
    pub batch_id: String,
    pub articles: Vec<FeedAnalysisArticle>,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct FeedAnalysisArticle {
    pub id: String,
    pub title: String,
    pub source_name: String,
    pub category: String,
    pub body: String,
    pub content_status: String,
    pub published_at_ms: i64,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct FeedSourcedStatement {
    pub text: String,
    pub source_ids: Vec<String>,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct FeedImplication {
    pub text: String,
    pub source_ids: Vec<String>,
    pub confidence: FeedConfidence,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum FeedConfidence {
    Low,
    Medium,
    High,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct FeedAnalysisEvent {
    pub title: String,
    pub category: String,
    pub summary: String,
    pub source_ids: Vec<String>,
    pub facts: Vec<FeedSourcedStatement>,
    pub implications: Vec<FeedImplication>,
    pub disagreements: Vec<FeedSourcedStatement>,
    pub questions: Vec<String>,
    pub tags: Vec<String>,
    pub importance: u8,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct FeedAnalyzeResponse {
    pub schema_version: u8,
    pub batch_id: String,
    pub events: Vec<FeedAnalysisEvent>,
}
impl FeedAnalyzeParams {
    pub fn valid(&self) -> bool {
        bounded(&self.batch_id, 512)
            && !self.articles.is_empty()
            && self.articles.len() <= 24
            && self
                .articles
                .iter()
                .map(|a| a.id.as_str())
                .collect::<HashSet<_>>()
                .len()
                == self.articles.len()
            && self.articles.iter().all(|a| {
                bounded(&a.id, 512)
                    && bounded(&a.title, 300)
                    && bounded(&a.source_name, 200)
                    && bounded(&a.category, 60)
                    && a.body.chars().count() <= 8000
                    && matches!(
                        a.content_status.as_str(),
                        "titleOnly" | "summary" | "full" | "excerpt"
                    )
                    && a.published_at_ms >= 0
            })
            && self
                .articles
                .iter()
                .map(|a| a.body.chars().count() + a.title.chars().count())
                .sum::<usize>()
                <= 48000
    }
}
impl FeedAnalyzeResponse {
    pub fn valid_for(&self, request: &FeedAnalyzeParams) -> bool {
        if !request.valid()
            || self.schema_version != 1
            || self.batch_id != request.batch_id
            || self.events.len() > 24
        {
            return false;
        }
        let mut remaining: HashSet<&str> = request.articles.iter().map(|a| a.id.as_str()).collect();
        for e in &self.events {
            if !bounded(&e.title, 300)
                || !bounded(&e.category, 60)
                || !bounded(&e.summary, 1200)
                || e.importance > 100
                || e.source_ids.is_empty()
                || e.source_ids.len() > 24
                || !e.source_ids.iter().all(|id| remaining.remove(id.as_str()))
                || e.facts.len() > 8
                || e.implications.len() > 6
                || e.disagreements.len() > 6
                || !strings(&e.questions, 6, 500)
                || !strings(&e.tags, 8, 60)
            {
                return false;
            }
            let references = |text: &str, ids: &[String]| {
                bounded(text, 2000)
                    && !ids.is_empty()
                    && strings(ids, 24, 512)
                    && ids.iter().all(|id| e.source_ids.contains(id))
            };
            if !e
                .facts
                .iter()
                .chain(e.disagreements.iter())
                .all(|f| references(&f.text, &f.source_ids))
                || !e
                    .implications
                    .iter()
                    .all(|f| references(&f.text, &f.source_ids))
            {
                return false;
            }
        }
        remaining.is_empty()
    }
}
fn bounded(s: &str, max: usize) -> bool {
    !s.trim().is_empty() && s.chars().count() <= max
}
fn strings(values: &[String], max: usize, length: usize) -> bool {
    values.len() <= max
        && values.iter().all(|v| bounded(v, length))
        && values.iter().collect::<HashSet<_>>().len() == values.len()
}

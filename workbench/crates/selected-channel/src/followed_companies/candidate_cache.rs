use std::collections::{HashMap, HashSet};

use super::QccSearchCandidate;

pub(super) const CANDIDATE_TTL_MS: i64 = 15 * 60 * 1_000;
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CompanySearchResult {
    pub search_session_id: String,
    pub groups: Vec<CompanySearchGroup>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CompanySearchGroup {
    pub query_id: String,
    pub original_query: String,
    pub candidates: Vec<CompanyCandidate>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CompanyCandidate {
    pub candidate_id: String,
    pub name: String,
    pub unified_social_credit_code: Option<String>,
    pub status: String,
    pub legal_representative: String,
    pub region: String,
    pub registered_capital: String,
    pub established_on: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CandidateSelection {
    pub query_id: String,
    pub candidate_id: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FollowRequest {
    pub search_session_id: String,
    pub selections: Vec<CandidateSelection>,
}

pub(super) struct CandidateCache {
    sessions: HashMap<String, CachedSession>,
}

impl CandidateCache {
    pub(super) fn new() -> Self {
        Self {
            sessions: HashMap::new(),
        }
    }

    pub(super) fn insert(
        &mut self,
        session_id: String,
        now_ms: i64,
        expires_at_ms: i64,
        candidates: HashMap<String, HashMap<String, QccSearchCandidate>>,
    ) {
        self.remove_expired(now_ms);
        self.sessions.insert(
            session_id,
            CachedSession {
                expires_at_ms,
                candidates,
            },
        );
    }

    pub(super) fn resolve(
        &mut self,
        request: &FollowRequest,
        now_ms: i64,
    ) -> Result<Vec<QccSearchCandidate>, CacheError> {
        if request.selections.len() > 200 {
            return Err(CacheError::InvalidSelection);
        }
        self.remove_expired(now_ms);
        let session = self
            .sessions
            .get(&request.search_session_id)
            .ok_or(CacheError::ExpiredOrUnknown)?;
        let mut selected_pairs = HashSet::new();
        let mut selected_queries = HashSet::new();
        let mut selected_urls = HashSet::new();
        let mut candidates = Vec::new();
        for selection in &request.selections {
            if selection.query_id.trim().is_empty()
                || selection.candidate_id.trim().is_empty()
                || !selected_pairs
                    .insert((selection.query_id.as_str(), selection.candidate_id.as_str()))
                || !selected_queries.insert(selection.query_id.as_str())
            {
                return Err(CacheError::InvalidSelection);
            }
            let candidate = session
                .candidates
                .get(&selection.query_id)
                .and_then(|items| items.get(&selection.candidate_id))
                .ok_or(CacheError::InvalidSelection)?;
            if selected_urls.insert(candidate.qcc_url.as_str()) {
                candidates.push(candidate.clone());
            }
        }
        Ok(candidates)
    }

    pub(super) fn consume(&mut self, session_id: &str) {
        self.sessions.remove(session_id);
    }

    pub(super) fn clear(&mut self) {
        self.sessions.clear();
    }

    fn remove_expired(&mut self, now_ms: i64) {
        self.sessions
            .retain(|_, session| now_ms < session.expires_at_ms);
    }
}

struct CachedSession {
    expires_at_ms: i64,
    candidates: HashMap<String, HashMap<String, QccSearchCandidate>>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum CacheError {
    ExpiredOrUnknown,
    InvalidSelection,
}

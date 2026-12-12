use std::path::Path;
use std::sync::Arc;

use chrono::Utc;
use thiserror::Error;

use crate::content::SessionCacheIntegrity;
use crate::store::{BrokerReportStore, StoreError};
use crate::{
    BrokerReport, BrokerReportPage, BrokerReportPageSource, ReportHubClient, ReportHubError,
    ReportHubPage,
};

const DEFAULT_SYNC_PAGE_SIZE: usize = 50;

pub struct BrokerReportService {
    pub(crate) store: BrokerReportStore,
    pub(crate) hub: ReportHubClient,
    pub(crate) session_cache_integrity: Arc<SessionCacheIntegrity>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BrokerReportRefresh {
    pub acquired: usize,
    pub source: BrokerReportPageSource,
    pub page: BrokerReportPage,
}

impl BrokerReportService {
    pub fn open(root: impl AsRef<Path>, hub: ReportHubClient) -> Result<Self, ServiceError> {
        let store = BrokerReportStore::open(root).map_err(ServiceError::from)?;
        crate::download::cleanup_storage(&store)?;
        Ok(Self {
            store,
            hub,
            session_cache_integrity: Arc::new(SessionCacheIntegrity::default()),
        })
    }

    pub fn clear_session_cache(&self) -> Result<(), ServiceError> {
        self.session_cache_integrity.clear();
        crate::download::clear_session_cache(&self.store)
    }

    pub fn clear_account_session(&self) -> Result<(), ServiceError> {
        self.hub.invalidate_account_session();
        self.session_cache_integrity.clear();
        crate::download::clear_session_cache(&self.store)
    }

    pub fn clear_session_staging(&self) -> Result<(), ServiceError> {
        crate::download::clear_session_storage(&self.store)
    }

    pub fn claim_legacy_data(&self, account_id: &str) -> Result<usize, ServiceError> {
        self.store
            .claim_legacy_data(account_id)
            .map_err(ServiceError::from)
    }

    pub async fn refresh(&self, account_id: &str) -> Result<BrokerReportRefresh, ServiceError> {
        match self
            .store
            .change_cursor(account_id)
            .map_err(ServiceError::from)?
        {
            Some(cursor) => self.refresh_changes(account_id, cursor).await,
            None => self.refresh_baseline(account_id).await,
        }
    }

    pub fn history(
        &self,
        account_id: &str,
        before: Option<&str>,
        limit: usize,
    ) -> Result<BrokerReportPage, ServiceError> {
        self.store
            .history(account_id, before, limit)
            .map_err(ServiceError::from)
    }

    pub async fn load_more(
        &self,
        account_id: &str,
        page_cursor: &str,
        limit: usize,
    ) -> Result<BrokerReportPage, ServiceError> {
        if page_cursor.is_empty() {
            return Err(ServiceError::InvalidCursor);
        }
        let page = self.hub.latest(Some(page_cursor), limit).await?;
        self.persist_cloud_page(account_id, page)
    }

    pub async fn search(
        &self,
        account_id: &str,
        query: &str,
        page_cursor: Option<&str>,
        limit: usize,
    ) -> Result<BrokerReportPage, ServiceError> {
        let query = query.trim();
        if query.is_empty() || query.chars().count() > 200 {
            return Err(ServiceError::InvalidQuery);
        }
        match self.hub.search(query, page_cursor, limit).await {
            Ok(page) => self.persist_cloud_page(account_id, page),
            Err(error) if cloud_unavailable(&error) => Ok(BrokerReportPage {
                data: self
                    .store
                    .local_search(account_id, query, limit)
                    .map_err(ServiceError::from)?,
                next_cursor: None,
                source: BrokerReportPageSource::LocalHistory,
            }),
            Err(error) => Err(error.into()),
        }
    }

    pub fn recent(
        &self,
        account_id: &str,
        before: Option<&str>,
        limit: usize,
    ) -> Result<BrokerReportPage, ServiceError> {
        self.store
            .recent_page(account_id, before, limit)
            .map_err(ServiceError::from)
    }

    pub fn mark_read(&self, account_id: &str, id: &str) -> Result<BrokerReport, ServiceError> {
        self.store
            .mark_read(account_id, id, now_ms())
            .map_err(ServiceError::from)?;
        self.store
            .report(account_id, id)
            .map_err(ServiceError::from)?
            .ok_or(ServiceError::ReportNotFound)
    }

    async fn refresh_baseline(
        &self,
        account_id: &str,
    ) -> Result<BrokerReportRefresh, ServiceError> {
        match self.hub.latest(None, DEFAULT_SYNC_PAGE_SIZE).await {
            Ok(page) => {
                let acquired = page.data.len();
                self.store
                    .replace_baseline(account_id, &page.data, &page.change_cursor, now_ms())
                    .map_err(ServiceError::from)?;
                Ok(BrokerReportRefresh {
                    acquired,
                    source: BrokerReportPageSource::Cloud,
                    page: self.attach_cloud_page(account_id, page)?,
                })
            }
            Err(error) if cloud_unavailable(&error) => self.local_refresh(account_id),
            Err(error) => Err(error.into()),
        }
    }

    async fn refresh_changes(
        &self,
        account_id: &str,
        mut cursor: String,
    ) -> Result<BrokerReportRefresh, ServiceError> {
        let mut acquired = 0;
        loop {
            let changes = match self.hub.changes(&cursor, DEFAULT_SYNC_PAGE_SIZE).await {
                Ok(changes) => changes,
                Err(ReportHubError::CursorResetRequired) => {
                    return self.refresh_baseline(account_id).await;
                }
                Err(error) if cloud_unavailable(&error) => return self.local_refresh(account_id),
                Err(error) => return Err(error.into()),
            };
            let received = changes.data.len();
            if received > 0 && changes.next_change_cursor == cursor {
                return Err(ServiceError::CursorStalled);
            }
            acquired += self
                .store
                .apply_changes_and_cursor(
                    account_id,
                    &changes.data,
                    &changes.next_change_cursor,
                    now_ms(),
                )
                .map_err(ServiceError::from)?;
            cursor = changes.next_change_cursor;
            if received < DEFAULT_SYNC_PAGE_SIZE {
                return match self.hub.latest(None, DEFAULT_SYNC_PAGE_SIZE).await {
                    Ok(page) => Ok(BrokerReportRefresh {
                        acquired,
                        source: BrokerReportPageSource::Cloud,
                        page: self.persist_cloud_page(account_id, page)?,
                    }),
                    Err(error) if cloud_unavailable(&error) => self.local_refresh(account_id),
                    Err(error) => Err(error.into()),
                };
            }
        }
    }

    fn persist_cloud_page(
        &self,
        account_id: &str,
        page: ReportHubPage,
    ) -> Result<BrokerReportPage, ServiceError> {
        self.store
            .upsert_visible_page(account_id, &page.data)
            .map_err(ServiceError::from)?;
        self.attach_cloud_page(account_id, page)
    }

    fn attach_cloud_page(
        &self,
        account_id: &str,
        page: ReportHubPage,
    ) -> Result<BrokerReportPage, ServiceError> {
        let data = page
            .data
            .iter()
            .map(|report| {
                self.store
                    .report(account_id, &report.id)
                    .map_err(ServiceError::from)?
                    .ok_or(ServiceError::ReportNotFound)
            })
            .collect::<Result<Vec<_>, _>>()?;
        Ok(BrokerReportPage {
            data,
            next_cursor: page.next_page_cursor,
            source: BrokerReportPageSource::Cloud,
        })
    }

    fn local_refresh(&self, account_id: &str) -> Result<BrokerReportRefresh, ServiceError> {
        Ok(BrokerReportRefresh {
            acquired: 0,
            source: BrokerReportPageSource::LocalHistory,
            page: self
                .store
                .history(account_id, None, DEFAULT_SYNC_PAGE_SIZE)
                .map_err(ServiceError::from)?,
        })
    }
}

fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

fn cloud_unavailable(error: &ReportHubError) -> bool {
    matches!(error, ReportHubError::Request(_))
        || matches!(error, ReportHubError::Status(status) if (500..=599).contains(status))
}

#[derive(Debug, Error)]
pub enum ServiceError {
    #[error("broker_reports_storage")]
    Storage,
    #[error(transparent)]
    ReportHub(#[from] ReportHubError),
    #[error(transparent)]
    Content(#[from] crate::ContentError),
    #[error("broker_reports_storage_io")]
    Io(#[from] std::io::Error),
    #[error("broker_reports_search_query_invalid")]
    InvalidQuery,
    #[error("broker_reports_cursor_invalid")]
    InvalidCursor,
    #[error("broker_reports_cloud_cursor_stalled")]
    CursorStalled,
    #[error("broker_reports_report_not_found")]
    ReportNotFound,
}

impl From<StoreError> for ServiceError {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::ReportNotFound => Self::ReportNotFound,
            _ => Self::Storage,
        }
    }
}

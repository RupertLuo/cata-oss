//! Durable background usage: the sink owns worker lifetime, the service owns retry/acknowledgement,
//! the repository owns SQLite and the account gateway binds each queued event to its owner.
mod account_binding_gateway;
mod auth_usage_gateway;
mod ports;
mod usage_outbox_repository;
mod usage_upload_service;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use catalyst_auth_client::{CatalystAuthClient, ProductSessionStore};
use catalyst_runtime::model_tasks::background_usage::{
    BackgroundUsageDraft, BackgroundUsageRecordError, BackgroundUsageRecorder,
};
use chrono::Utc;
use tokio::sync::Notify;

pub use ports::{BackgroundUsageSubmissionApi, BackgroundUsageSubmissionFuture};

use account_binding_gateway::AccountBindingGateway;
use usage_outbox_repository::UsageOutboxRepository;
use usage_upload_service::UsageUploadService;

#[derive(Debug, thiserror::Error)]
pub enum BackgroundUsageError {
    #[error("background usage storage is unavailable")]
    Sqlite(#[from] rusqlite::Error),
    #[error("background usage storage is unavailable")]
    Io(#[from] std::io::Error),
    #[error("background usage session is unavailable")]
    Session(#[from] catalyst_auth_client::ClientError),
    #[error("background usage payload is invalid")]
    Json(#[from] serde_json::Error),
    #[error("background usage payload is invalid")]
    InvalidData,
    #[error("background usage identifier generation failed")]
    Random,
}

impl BackgroundUsageError {
    fn category(&self) -> &'static str {
        match self {
            Self::Sqlite(_) => "sqlite",
            Self::Io(_) => "io",
            Self::Session(_) => "session",
            Self::Json(_) => "json",
            Self::InvalidData => "invalid_data",
            Self::Random => "random",
        }
    }
}

#[derive(Debug)]
pub struct BackgroundUsageSink {
    outbox_path: PathBuf,
    outbox: Arc<UsageOutboxRepository>,
    binding: AccountBindingGateway,
    uploader: Arc<UsageUploadService>,
    notify: Arc<Notify>,
    /// Signals the background worker to perform a final flush and exit.
    shutdown: Arc<AtomicBool>,
    /// Wakes the worker immediately so it can observe the shutdown flag.
    shutdown_notify: Arc<Notify>,
}

impl BackgroundUsageSink {
    pub fn open(
        path: impl AsRef<Path>,
        auth: Arc<CatalystAuthClient>,
    ) -> Result<Arc<Self>, BackgroundUsageError> {
        let sessions = auth.session_store().clone();
        let api: Arc<dyn BackgroundUsageSubmissionApi> = auth;
        Self::open_with_api_started(path, sessions, api)
    }

    #[doc(hidden)]
    pub fn open_with_api(
        path: impl AsRef<Path>,
        sessions: ProductSessionStore,
        api: Arc<dyn BackgroundUsageSubmissionApi>,
    ) -> Result<Arc<Self>, BackgroundUsageError> {
        let outbox_path = path.as_ref().to_path_buf();
        let outbox = Arc::new(UsageOutboxRepository::open(&outbox_path)?);
        let binding = AccountBindingGateway::new(sessions, outbox.installation_id().to_string());
        let uploader = Arc::new(UsageUploadService::new(
            Arc::clone(&outbox),
            binding.clone(),
            api,
        ));
        Ok(Arc::new(Self {
            outbox_path,
            outbox,
            binding,
            uploader,
            notify: Arc::new(Notify::new()),
            shutdown: Arc::new(AtomicBool::new(false)),
            shutdown_notify: Arc::new(Notify::new()),
        }))
    }

    #[doc(hidden)]
    pub fn open_with_api_started(
        path: impl AsRef<Path>,
        sessions: ProductSessionStore,
        api: Arc<dyn BackgroundUsageSubmissionApi>,
    ) -> Result<Arc<Self>, BackgroundUsageError> {
        let sink = Self::open_with_api(path, sessions, api)?;
        sink.start();
        Ok(sink)
    }

    fn start(self: &Arc<Self>) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            tracing::warn!(code = "background_usage_worker_not_started");
            return;
        };
        let outbox_path = self.outbox_path.clone();
        let uploader = Arc::clone(&self.uploader);
        let notify = Arc::clone(&self.notify);
        let shutdown = Arc::clone(&self.shutdown);
        let shutdown_notify = Arc::clone(&self.shutdown_notify);
        runtime.spawn(async move {
            loop {
                if let Err(error) = uploader.flush_once(Utc::now().timestamp()).await {
                    tracing::warn!(
                        code = "background_usage_upload_failed",
                        stage = "flush",
                        category = error.category(),
                        path = %outbox_path.display(),
                        error = ?error
                    );
                }
                if shutdown.load(Ordering::Acquire) {
                    break;
                }
                tokio::select! {
                    () = shutdown_notify.notified() => {
                        if shutdown.load(Ordering::Acquire) { break; }
                    }
                    () = notify.notified() => {}
                    () = tokio::time::sleep(std::time::Duration::from_secs(30)) => {}
                }
            }
            // Final flush on shutdown is best-effort; do not propagate errors.
            if let Err(error) = uploader.flush_once(Utc::now().timestamp()).await {
                tracing::debug!(
                    code = "background_usage_shutdown_flush_failed",
                    category = error.category(),
                    error = ?error
                );
            }
        });
    }

    #[doc(hidden)]
    pub async fn flush_once_at(&self, now: i64) -> Result<(), BackgroundUsageError> {
        self.uploader.flush_once(now).await
    }

    #[doc(hidden)]
    pub fn pending_event_ids(&self) -> Result<Vec<String>, BackgroundUsageError> {
        self.outbox.pending_event_ids()
    }
}

impl Drop for BackgroundUsageSink {
    fn drop(&mut self) {
        self.shutdown.store(true, Ordering::Release);
        self.shutdown_notify.notify_one();
    }
}

impl BackgroundUsageRecorder for BackgroundUsageSink {
    fn record(&self, draft: BackgroundUsageDraft) -> Result<(), BackgroundUsageRecordError> {
        let binding = self
            .binding
            .current()
            .map_err(|_| BackgroundUsageRecordError)?
            .ok_or(BackgroundUsageRecordError)?;
        self.outbox
            .enqueue(&binding, draft, Utc::now().timestamp())
            .map_err(|_| BackgroundUsageRecordError)?;
        self.notify.notify_one();
        Ok(())
    }
}

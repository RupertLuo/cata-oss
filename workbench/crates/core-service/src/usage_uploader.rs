//! Open-source local edition stub for usage uploads (telemetry/usage upload is disabled).

use std::sync::Arc;

use catalyst_codex_runtime_client::CodexRuntimeSession;
use tokio::sync::RwLock as AsyncRwLock;

use crate::UsageOutbox;

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub enum UsageUploadOutcome {
    Idle,
    Deferred,
    Submitted { accepted: usize, rejected: usize },
}

pub struct UsageUploader {
    outbox: Arc<UsageOutbox>,
}

impl UsageUploader {
    pub fn with_session_barrier_and_acknowledgement(
        outbox: Arc<UsageOutbox>,
        _transport: Arc<CodexRuntimeSession>,
        _session_barrier: Arc<AsyncRwLock<()>>,
        _on_acknowledged: Option<Arc<dyn Fn() + Send + Sync>>,
    ) -> Self {
        Self { outbox }
    }

    pub async fn run_once(&self, _now_secs: i64) -> Result<UsageUploadOutcome, ()> {
        let outbox = Arc::clone(&self.outbox);
        let _ = tokio::task::spawn_blocking(move || outbox.clear_session()).await;
        Ok(UsageUploadOutcome::Idle)
    }
}

use super::account_operation::AccountOperationLock;
use super::{
    account_controller::account_rpc_error,
    router::{CatalystRpcFuture, CatalystRpcHandler},
    support::{invalid_params, parse_params, serialize},
};
use crate::application::account::ports::AccountApi;
use catalyst_app_server_protocol::{
    MODEL_ANALYSIS_METHOD, MODEL_EMBEDDING_METHOD, MODEL_RERANK_METHOD, ModelAnalysisParams,
    ModelAnalysisResponse, ModelEmbeddingParams, ModelRerankParams,
};
use catalyst_runtime::model_tasks::structured_analysis::{
    AnalysisError, CatalystStructuredAnalyzer, StructuredAnalysisRequest,
};
use std::sync::{Arc, Weak};

struct AnalysisLease {
    account: String,
    // Hold the account transition lock until the last concurrent request finishes.
    _guard: tokio::sync::OwnedMutexGuard<()>,
}

pub(crate) struct AnalysisController {
    analyzer: Option<CatalystStructuredAnalyzer>,
    account: Arc<dyn AccountApi>,
    operation_lock: Arc<AccountOperationLock>,
    lease: tokio::sync::Mutex<Weak<AnalysisLease>>,
    slots: tokio::sync::Semaphore,
}
impl std::fmt::Debug for AnalysisController {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AnalysisController").finish_non_exhaustive()
    }
}
impl AnalysisController {
    pub(crate) fn new(
        analyzer: Option<CatalystStructuredAnalyzer>,
        account: Arc<dyn AccountApi>,
    ) -> Self {
        Self {
            analyzer,
            account,
            operation_lock: Arc::new(AccountOperationLock::default()),
            lease: tokio::sync::Mutex::new(Weak::new()),
            slots: tokio::sync::Semaphore::new(2),
        }
    }
    pub(crate) fn with_operation_lock(mut self, lock: Arc<AccountOperationLock>) -> Self {
        self.operation_lock = lock;
        self
    }
    async fn authorize(
        &self,
        account: &str,
    ) -> Result<Arc<AnalysisLease>, codex_app_server_protocol::JSONRPCErrorError> {
        let mut shared = self.lease.lock().await;
        if self.operation_lock.foreground_waiting() {
            return Err(unavailable());
        }
        if let Some(lease) = shared.upgrade() {
            return if lease.account == account {
                Ok(lease)
            } else {
                Err(unavailable())
            };
        }
        let guard = self
            .operation_lock
            .clone()
            .try_lock_owned()
            .map_err(|_| unavailable())?;
        let session = self
            .account
            .account_status()
            .await
            .map_err(account_rpc_error)?;
        if session.user.id != account
            || session.access != catalyst_auth_protocol::AccessState::Active
        {
            return Err(unavailable());
        }
        self.account
            .ensure_managed_credentials()
            .await
            .map_err(account_rpc_error)?;
        let lease = Arc::new(AnalysisLease {
            account: account.into(),
            _guard: guard,
        });
        *shared = Arc::downgrade(&lease);
        Ok(lease)
    }
}
impl CatalystRpcHandler for AnalysisController {
    fn methods(&self) -> &'static [&'static str] {
        &[
            MODEL_ANALYSIS_METHOD,
            MODEL_EMBEDDING_METHOD,
            MODEL_RERANK_METHOD,
        ]
    }
    fn handle<'a>(
        &'a self,
        _context: &'a codex_app_server::AppServerRpcContext,
        method: &'a str,
        params: Option<serde_json::Value>,
    ) -> CatalystRpcFuture<'a> {
        Box::pin(async move {
            let request = match method {
                MODEL_ANALYSIS_METHOD => {
                    Task::Analyze(parse_params::<ModelAnalysisParams>(params)?)
                }
                MODEL_EMBEDDING_METHOD => {
                    Task::Embed(parse_params::<ModelEmbeddingParams>(params)?)
                }
                MODEL_RERANK_METHOD => Task::Rerank(parse_params::<ModelRerankParams>(params)?),
                _ => return Err(invalid_params()),
            };
            let account = request.account().to_owned();
            if account.is_empty() || account.len() > 512 {
                return Err(invalid_params());
            }
            let analyzer = self.analyzer.as_ref().ok_or_else(unavailable)?;
            let _slot = self.slots.try_acquire().map_err(|_| unavailable())?;
            // Subscribe before authorization so a transition cannot be missed while
            // checking credentials or joining an existing concurrent lease.
            let mut interrupted = self.operation_lock.analysis_interrupt();
            let work = tokio::time::timeout(std::time::Duration::from_secs(50), async {
                let _lease = self.authorize(&account).await?;
                let output = match request {
                    Task::Analyze(params) => {
                        analyzer
                            .analyze(StructuredAnalysisRequest {
                                model: params.model,
                                input: params.input,
                                schema: params.schema,
                            })
                            .await
                    }
                    Task::Embed(params) => analyzer.embed(&params.model, &params.input).await,
                    Task::Rerank(params) => {
                        analyzer
                            .rerank(&params.model, &params.query, &params.documents)
                            .await
                    }
                }
                .map_err(|error| {
                    tracing::warn!(code="model_analysis_failed",stage=?error);
                    match error {
                        AnalysisError::InvalidInput => invalid_params(),
                        _ => unavailable(),
                    }
                })?;
                serialize(ModelAnalysisResponse { output })
            });
            tokio::select! {
                biased;
                _ = interrupted.changed() => Err(unavailable()),
                result = work => result.map_err(|_| unavailable())?,
            }
        })
    }
}
enum Task {
    Analyze(ModelAnalysisParams),
    Embed(ModelEmbeddingParams),
    Rerank(ModelRerankParams),
}
impl Task {
    fn account(&self) -> &str {
        match self {
            Self::Analyze(p) => &p.expected_account_id,
            Self::Embed(p) => &p.expected_account_id,
            Self::Rerank(p) => &p.expected_account_id,
        }
    }
}
fn unavailable() -> codex_app_server_protocol::JSONRPCErrorError {
    codex_app_server_protocol::JSONRPCErrorError {
        code: -32000,
        message: "Structured model analysis is unavailable.".into(),
        data: Some(
            serde_json::json!({"code":"model_analysis_unavailable","action":"Check the active account and model connection, then retry."}),
        ),
    }
}

#[cfg(test)]
#[path = "analysis_controller_tests.rs"]
mod tests;

//! Validate the product batch before submitting it; preserve caller-provided identity and metrics.
#![allow(dead_code)]
use super::ports::{UsageSubmissionError, UsageSubmissionPort};
use catalyst_auth_protocol::{
    MAX_USAGE_BATCH_BYTES, ModelUsageEvent, UsageEventsBatchRequest, UsageEventsBatchResponse,
};
use std::sync::Arc;

pub(crate) struct UsageSubmissionService {
    account: Arc<dyn UsageSubmissionPort>,
}
impl UsageSubmissionService {
    pub(crate) fn new(account: Arc<dyn UsageSubmissionPort>) -> Self {
        Self { account }
    }
    pub(crate) async fn submit(
        &self,
        events: Vec<ModelUsageEvent>,
    ) -> Result<UsageEventsBatchResponse, UsageSubmissionError> {
        let batch = UsageEventsBatchRequest {
            events: events.clone(),
        };
        batch
            .validate(chrono::Utc::now())
            .map_err(|_| UsageSubmissionError::InvalidBatch)?;
        if serde_json::to_vec(&batch)
            .map_err(|_| UsageSubmissionError::InvalidBatch)?
            .len()
            > MAX_USAGE_BATCH_BYTES
        {
            return Err(UsageSubmissionError::InvalidBatch);
        }

        let event_count = events.len();
        let response = self.account.submit(events).await?;
        tracing::info!(
            target: "catalyst_usage",
            event_count,
            accepted_count = response.accepted.len(),
            duplicate_count = response.duplicate.len(),
            rejected_count = response.rejected.len(),
            "model usage batch submitted"
        );
        Ok(response)
    }
}

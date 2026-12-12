//! Validates and uploads usage batches through the active authority.
use super::CatalystAuthClient;
use crate::ClientError;
use catalyst_auth_protocol::{
    MAX_USAGE_BATCH_BYTES, ModelUsageEvent, UsageEventsBatchRequest, UsageEventsBatchResponse,
};
use reqwest::Method;

impl CatalystAuthClient {
    pub async fn submit_usage_events(
        &self,
        events: Vec<ModelUsageEvent>,
    ) -> Result<UsageEventsBatchResponse, ClientError> {
        let batch = UsageEventsBatchRequest { events };
        batch.validate(chrono::Utc::now()).map_err(|_| {
            ClientError::remote(catalyst_auth_protocol::AuthErrorCode::InvalidRequest)
        })?;
        if serde_json::to_vec(&batch)
            .map_err(|_| ClientError::invalid_response())?
            .len()
            > MAX_USAGE_BATCH_BYTES
        {
            return Err(ClientError::remote(
                catalyst_auth_protocol::AuthErrorCode::InvalidRequest,
            ));
        }
        self.send_runtime(Method::POST, "v1/usage/events:batch", &batch)
            .await
    }
}

impl CatalystAuthClient {
    pub async fn submit_product_telemetry(
        &self,
        batch: catalyst_auth_protocol::ProductTelemetryBatchRequest,
    ) -> Result<catalyst_auth_protocol::ProductTelemetryBatchResponse, ClientError> {
        batch.validate(chrono::Utc::now()).map_err(|_| {
            ClientError::remote(catalyst_auth_protocol::AuthErrorCode::InvalidRequest)
        })?;
        self.send_runtime(Method::POST, "v1/product-telemetry/batches", &batch)
            .await
    }
}

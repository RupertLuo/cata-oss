use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

pub const PRODUCT_TELEMETRY_SCHEMA_VERSION: u16 = 1;
pub const MAX_PRODUCT_TELEMETRY_BUCKETS: usize = 100;
pub const MAX_PRODUCT_TELEMETRY_BATCH_BYTES: usize = 100 * 1024;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ProductTelemetryBucket {
    pub bucket_id: String,
    pub from: String,
    pub to: String,
    pub module: String,
    pub action: String,
    pub success_count: u64,
    pub failure_count: u64,
    pub total_duration_ms: u64,
}
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ProductTelemetryBatchRequest {
    pub schema_version: u16,
    pub client_version: String,
    pub platform: String,
    pub batch_id: String,
    pub buckets: Vec<ProductTelemetryBucket>,
}
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ProductTelemetryBatchResponse {
    pub accepted: Vec<String>,
    pub duplicate: Vec<String>,
    pub rejected: Vec<ProductTelemetryRejection>,
}
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ProductTelemetryRejection {
    pub bucket_id: String,
    pub code: String,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ProductTelemetryValidationError;
impl ProductTelemetryBatchRequest {
    pub fn validate(&self, now: DateTime<Utc>) -> Result<(), ProductTelemetryValidationError> {
        if self.schema_version != PRODUCT_TELEMETRY_SCHEMA_VERSION
            || self.buckets.is_empty()
            || self.buckets.len() > MAX_PRODUCT_TELEMETRY_BUCKETS
            || self.batch_id.is_empty()
            || self.client_version.is_empty()
            || self.platform.is_empty()
        {
            return Err(ProductTelemetryValidationError);
        }
        let mut ids = HashSet::new();
        for b in &self.buckets {
            let from = DateTime::parse_from_rfc3339(&b.from)
                .map_err(|_| ProductTelemetryValidationError)?
                .with_timezone(&Utc);
            let to = DateTime::parse_from_rfc3339(&b.to)
                .map_err(|_| ProductTelemetryValidationError)?
                .with_timezone(&Utc);
            if to <= from
                || from > now + chrono::Duration::minutes(5)
                || from < now - chrono::Duration::days(30)
                || !ids.insert(&b.bucket_id)
                || b.module.is_empty()
                || b.action.is_empty()
            {
                return Err(ProductTelemetryValidationError);
            }
        }
        if serde_json::to_vec(self)
            .map_err(|_| ProductTelemetryValidationError)?
            .len()
            > MAX_PRODUCT_TELEMETRY_BATCH_BYTES
        {
            return Err(ProductTelemetryValidationError);
        }
        Ok(())
    }
}

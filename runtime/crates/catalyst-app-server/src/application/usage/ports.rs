#![allow(dead_code)]
use catalyst_auth_protocol::{ModelUsageEvent, UsageEventsBatchResponse};
use std::future::Future;
use std::pin::Pin;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum UsageSubmissionError {
    InvalidBatch,
    AuthRequired,
    Unavailable,
}

pub(crate) type UsagePortFuture<'a> = Pin<
    Box<dyn Future<Output = Result<UsageEventsBatchResponse, UsageSubmissionError>> + Send + 'a>,
>;
pub(crate) trait UsageSubmissionPort: Send + Sync {
    fn submit(&self, events: Vec<ModelUsageEvent>) -> UsagePortFuture<'_>;
}

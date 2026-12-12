use std::future::Future;
use std::pin::Pin;

use catalyst_auth_protocol::{ModelUsageEvent, UsageEventsBatchResponse};

pub type BackgroundUsageSubmissionFuture<'a> =
    Pin<Box<dyn Future<Output = Result<UsageEventsBatchResponse, ()>> + Send + 'a>>;

pub trait BackgroundUsageSubmissionApi: std::fmt::Debug + Send + Sync {
    fn submit(&self, events: Vec<ModelUsageEvent>) -> BackgroundUsageSubmissionFuture<'_>;
}

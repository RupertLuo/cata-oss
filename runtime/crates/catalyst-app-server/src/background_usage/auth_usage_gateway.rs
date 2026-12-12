//! Auth transport implementation; retry and acknowledgement policy belong to UsageUploadService.
use super::ports::{BackgroundUsageSubmissionApi, BackgroundUsageSubmissionFuture};
use catalyst_auth_client::CatalystAuthClient;
use catalyst_auth_protocol::ModelUsageEvent;

impl BackgroundUsageSubmissionApi for CatalystAuthClient {
    fn submit(&self, events: Vec<ModelUsageEvent>) -> BackgroundUsageSubmissionFuture<'_> {
        Box::pin(async move { self.submit_usage_events(events).await.map_err(|_| ()) })
    }
}

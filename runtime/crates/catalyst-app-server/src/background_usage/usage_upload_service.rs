use super::ports::BackgroundUsageSubmissionApi;
use std::collections::BTreeSet;
use std::sync::Arc;

use catalyst_auth_protocol::{ModelUsageEvent, UsageEventsBatchResponse};

use super::BackgroundUsageError;
use super::account_binding_gateway::AccountBindingGateway;
use super::usage_outbox_repository::UsageOutboxRepository;

#[derive(Debug)]
pub(super) struct UsageUploadService {
    outbox: Arc<UsageOutboxRepository>,
    binding: AccountBindingGateway,
    api: Arc<dyn BackgroundUsageSubmissionApi>,
}

impl UsageUploadService {
    pub(super) fn new(
        outbox: Arc<UsageOutboxRepository>,
        binding: AccountBindingGateway,
        api: Arc<dyn BackgroundUsageSubmissionApi>,
    ) -> Self {
        Self {
            outbox,
            binding,
            api,
        }
    }

    pub(super) async fn flush_once(&self, now: i64) -> Result<(), BackgroundUsageError> {
        let Some(binding) = self.binding.current()? else {
            return Ok(());
        };
        let events = self.outbox.ready(&binding, now)?;
        if events.is_empty() {
            return Ok(());
        }
        match self.api.submit(events.clone()).await {
            Ok(response) if response_covers(&events, &response) => {
                self.outbox.apply(&binding, &response, now)
            }
            Ok(_) => self.outbox.retry(&binding, &events, now),
            Err(()) => self.outbox.retry(&binding, &events, now),
        }
    }
}

fn response_covers(events: &[ModelUsageEvent], response: &UsageEventsBatchResponse) -> bool {
    let expected = events
        .iter()
        .map(|event| event.event_id.as_str())
        .collect::<BTreeSet<_>>();
    let mut actual = BTreeSet::new();
    response
        .accepted
        .iter()
        .chain(&response.duplicate)
        .map(String::as_str)
        .chain(
            response
                .rejected
                .iter()
                .map(|rejection| rejection.event_id.as_str()),
        )
        .all(|event_id| actual.insert(event_id))
        && actual == expected
}

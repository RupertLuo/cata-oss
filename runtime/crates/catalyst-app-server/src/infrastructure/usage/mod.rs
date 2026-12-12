//! Auth client adaptation and compatibility with the published submission port.
#![allow(dead_code)]
use crate::application::usage::ports::{
    UsagePortFuture, UsageSubmissionError, UsageSubmissionPort,
};
use catalyst_auth_client::{CatalystAuthClient, ClientError};
use catalyst_auth_protocol::{AuthErrorCode, ModelUsageEvent, UsageEventsBatchResponse};
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

pub type UsageSubmissionFuture<'a> =
    Pin<Box<dyn Future<Output = Result<UsageEventsBatchResponse, ClientError>> + Send + 'a>>;

pub trait UsageSubmissionApi: Send + Sync {
    fn submit_usage_events(&self, events: Vec<ModelUsageEvent>) -> UsageSubmissionFuture<'_>;
}

impl UsageSubmissionApi for CatalystAuthClient {
    fn submit_usage_events(&self, events: Vec<ModelUsageEvent>) -> UsageSubmissionFuture<'_> {
        Box::pin(CatalystAuthClient::submit_usage_events(self, events))
    }
}

pub(crate) struct UsageSubmissionGateway(pub(crate) Arc<dyn UsageSubmissionApi>);

impl UsageSubmissionPort for UsageSubmissionGateway {
    fn submit(&self, events: Vec<ModelUsageEvent>) -> UsagePortFuture<'_> {
        Box::pin(async move {
            self.0
                .submit_usage_events(events)
                .await
                .map_err(map_client_error)
        })
    }
}

fn map_client_error(error: ClientError) -> UsageSubmissionError {
    match error.code() {
        AuthErrorCode::InvalidRequest => UsageSubmissionError::InvalidBatch,
        AuthErrorCode::AuthRequired
        | AuthErrorCode::CatalystAccessDenied
        | AuthErrorCode::AccountRevoked
        | AuthErrorCode::DeviceKeyInvalid
        | AuthErrorCode::DeviceNotBound
        | AuthErrorCode::DeviceRevoked => UsageSubmissionError::AuthRequired,
        _ => UsageSubmissionError::Unavailable,
    }
}

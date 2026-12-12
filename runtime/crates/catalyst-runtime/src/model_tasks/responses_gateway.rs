//! Non-streaming model transport shared by title and schedule use cases.
use bytes::Bytes;
use codex_client::{HttpTransport, HttpTransportHandle, Request};
use http::Method;
use serde_json::Value;
use std::time::Duration;

#[derive(Clone)]
pub(super) struct BackgroundModelGateway {
    transport: HttpTransportHandle,
}
impl BackgroundModelGateway {
    pub(super) fn new(transport: HttpTransportHandle) -> Self {
        Self { transport }
    }
    pub(super) async fn execute(&self, body: Value, timeout: Duration) -> Result<Bytes, ()> {
        let mut request = Request::new(
            Method::POST,
            "https://catalyst.internal/v1/responses".to_string(),
        )
        .with_json(&body);
        request.timeout = Some(timeout);
        let started = std::time::Instant::now();
        let response = self.transport.execute(request).await.map_err(|error| {
            use codex_client::TransportError;
            let kind = match &error {
                TransportError::Http { status, .. } => {
                    tracing::warn!(
                        code = "background_model_http_failed",
                        status = status.as_u16()
                    );
                    "http"
                }
                TransportError::Timeout => "timeout",
                TransportError::Connection(_) => "connection",
                TransportError::Network(_) => "network",
                TransportError::Build(_) => "build",
                TransportError::RetryLimit => "retry_limit",
            };
            tracing::warn!(
                code = "background_model_transport_failed",
                kind,
                elapsed_ms = started.elapsed().as_millis() as u64
            );
        })?;
        if !response.status.is_success() {
            tracing::warn!(
                code = "background_model_http_failed",
                status = response.status.as_u16()
            );
            return Err(());
        }
        Ok(response.body)
    }
}

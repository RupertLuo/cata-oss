//! Update checks retain their legacy-session-only endpoint contract.
use super::CatalystAuthClient;
use crate::ClientError;
use catalyst_auth_protocol::{UpdateCheckRequest, UpdateCheckResponse};
use reqwest::Method;

impl CatalystAuthClient {
    pub async fn check_update(
        &self,
        request: UpdateCheckRequest,
    ) -> Result<UpdateCheckResponse, ClientError> {
        let session = self.require_session()?;
        self.send(
            Method::POST,
            "v1/updates/check",
            &request,
            Some(session.session_token()),
        )
        .await
    }
}

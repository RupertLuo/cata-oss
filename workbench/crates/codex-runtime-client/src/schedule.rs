use catalyst_protocol::{ScheduleParseParams, ScheduleParseResponse};

use crate::{CodexRuntimeSession, SessionError};

impl CodexRuntimeSession {
    pub async fn parse_schedule(
        &self,
        params: ScheduleParseParams,
    ) -> Result<ScheduleParseResponse, SessionError> {
        let params = serde_json::to_value(params).map_err(|_| SessionError::InvalidResponse)?;
        let response = self
            .client
            .request("catalyst/schedule/parse", params)
            .await?;
        serde_json::from_value(response).map_err(|_| SessionError::InvalidResponse)
    }
}

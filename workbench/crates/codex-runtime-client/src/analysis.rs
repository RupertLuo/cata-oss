use crate::{CodexRuntimeSession, SessionError};

impl CodexRuntimeSession {
    pub async fn analyze_model(
        &self,
        params: catalyst_protocol::ModelAnalysisParams,
    ) -> Result<catalyst_protocol::ModelAnalysisResponse, SessionError> {
        let params = serde_json::to_value(params).map_err(|_| SessionError::InvalidResponse)?;
        let response = self
            .client
            .request_with_timeout(
                "catalyst/model/analyze",
                params,
                std::time::Duration::from_secs(55),
            )
            .await?;
        serde_json::from_value(response).map_err(|_| SessionError::InvalidResponse)
    }
    pub async fn embed_model(
        &self,
        params: catalyst_protocol::ModelEmbeddingParams,
    ) -> Result<catalyst_protocol::ModelAnalysisResponse, SessionError> {
        let params = serde_json::to_value(params).map_err(|_| SessionError::InvalidResponse)?;
        let response = self
            .client
            .request_with_timeout(
                "catalyst/model/embed",
                params,
                std::time::Duration::from_secs(55),
            )
            .await?;
        serde_json::from_value(response).map_err(|_| SessionError::InvalidResponse)
    }

    pub async fn rerank_model(
        &self,
        params: catalyst_protocol::ModelRerankParams,
    ) -> Result<catalyst_protocol::ModelAnalysisResponse, SessionError> {
        let params = serde_json::to_value(params).map_err(|_| SessionError::InvalidResponse)?;
        let response = self
            .client
            .request_with_timeout(
                "catalyst/model/rerank",
                params,
                std::time::Duration::from_secs(55),
            )
            .await?;
        serde_json::from_value(response).map_err(|_| SessionError::InvalidResponse)
    }
}

use catalyst_protocol::{
    CredentialDeleteResponse, CredentialListResponse, CredentialMutationResponse,
    CredentialProviderParams, CredentialStoreParams, ProviderListResponse,
};
use serde::Deserialize;
use serde::Serialize;
use serde::de::DeserializeOwned;
use std::collections::BTreeMap;

use crate::{CodexRuntimeSession, SessionError};

impl CodexRuntimeSession {
    pub async fn list_providers(&self) -> Result<ProviderListResponse, SessionError> {
        let mut providers: ProviderListResponse = self
            .provider_request("catalyst/provider/list", serde_json::json!({}))
            .await?;
        if providers
            .model_providers
            .iter()
            .flat_map(|provider| &provider.models)
            .all(|model| {
                !model.supported_reasoning_efforts.is_empty()
                    && model.default_reasoning_effort.is_some()
            })
        {
            return Ok(providers);
        }
        let mut native_models = BTreeMap::new();
        let mut cursor = None;
        loop {
            let page: NativeModelListResponse = self
                .provider_request(
                    "model/list",
                    serde_json::json!({
                        "cursor": cursor,
                        "limit": 100,
                        "includeHidden": true,
                    }),
                )
                .await?;
            native_models.extend(
                page.data
                    .into_iter()
                    .map(|model| (model.model.clone(), model)),
            );
            let Some(next) = page.next_cursor else {
                break;
            };
            cursor = Some(next);
        }
        for model in providers
            .model_providers
            .iter_mut()
            .flat_map(|provider| provider.models.iter_mut())
        {
            let native = native_models
                .get(&model.id)
                .ok_or(SessionError::InvalidResponse)?;
            model.supported_reasoning_efforts = native
                .supported_reasoning_efforts
                .iter()
                .map(|option| option.reasoning_effort.clone())
                .collect();
            model.default_reasoning_effort = Some(native.default_reasoning_effort.clone());
        }
        Ok(providers)
    }

    pub async fn list_credentials(&self) -> Result<CredentialListResponse, SessionError> {
        self.provider_request("catalyst/credential/list", serde_json::json!({}))
            .await
    }

    pub async fn store_credential(
        &self,
        params: CredentialStoreParams,
    ) -> Result<CredentialMutationResponse, SessionError> {
        self.provider_request("catalyst/credential/store", params)
            .await
    }

    pub async fn revalidate_credential(
        &self,
        params: CredentialProviderParams,
    ) -> Result<CredentialMutationResponse, SessionError> {
        self.provider_request("catalyst/credential/revalidate", params)
            .await
    }

    pub async fn delete_credential(
        &self,
        params: CredentialProviderParams,
    ) -> Result<CredentialDeleteResponse, SessionError> {
        self.provider_request("catalyst/credential/delete", params)
            .await
    }

    async fn provider_request<P, R>(&self, method: &str, params: P) -> Result<R, SessionError>
    where
        P: Serialize,
        R: DeserializeOwned,
    {
        let params = serde_json::to_value(params).map_err(|_| SessionError::InvalidResponse)?;
        let response = self.client.request(method, params).await?;
        serde_json::from_value(response).map_err(|_| SessionError::InvalidResponse)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NativeModelListResponse {
    data: Vec<NativeModel>,
    next_cursor: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NativeModel {
    model: String,
    supported_reasoning_efforts: Vec<NativeReasoningEffort>,
    default_reasoning_effort: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NativeReasoningEffort {
    reasoning_effort: String,
}

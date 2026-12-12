//! Runtime entitlements, managed credentials, quota, devices and exact Skill-key authorization.
use super::{CatalystAuthClient, EmptyBody};
use crate::ClientError;
use catalyst_auth_protocol::{
    AuthAuthority, CapabilitiesResponse, DeviceSummary, DevicesResponse,
    ManagedCredentialsResponse, QuotaResponse, SkillDataKeyResponse, SkillKeyRequest,
    SuccessResponse,
};
use catalyst_private_skills::ReleaseIdentity;
use reqwest::Method;
use serde::Serialize;
use std::collections::BTreeSet;

const ACCOUNT_AUTHORIZATION_SCOPE: &str = "account";

impl CatalystAuthClient {
    pub async fn capabilities(&self) -> Result<BTreeSet<String>, ClientError> {
        let response: CapabilitiesResponse = self
            .send_runtime(Method::GET, "v1/capabilities", &EmptyBody {})
            .await?;
        Ok(response.capabilities)
    }

    pub async fn managed_credentials(&self) -> Result<ManagedCredentialsResponse, ClientError> {
        self.send_managed_credentials(None).await
    }

    pub async fn managed_credentials_for_set(
        &self,
        version: u32,
    ) -> Result<ManagedCredentialsResponse, ClientError> {
        self.send_managed_credentials(Some(version)).await
    }

    pub async fn quota(&self) -> Result<QuotaResponse, ClientError> {
        self.send_runtime(Method::GET, "v1/account/quota", &EmptyBody {})
            .await
    }

    async fn send_managed_credentials(
        &self,
        credential_set_version: Option<u32>,
    ) -> Result<ManagedCredentialsResponse, ClientError> {
        let session = self.store.load()?.ok_or_else(ClientError::auth_required)?;
        let device_id =
            (session.authority() == AuthAuthority::Legacy).then(|| session.device_id().to_string());
        self.send_runtime(
            Method::POST,
            "v1/provider-credentials",
            &RuntimeManagedCredentialsRequest {
                device_id,
                credential_set_version,
            },
        )
        .await
    }

    pub async fn devices(&self) -> Result<Vec<DeviceSummary>, ClientError> {
        let response: DevicesResponse = self
            .send_runtime(Method::GET, "v1/devices", &EmptyBody {})
            .await?;
        Ok(response.devices)
    }

    pub async fn revoke_device(&self, device_id: String) -> Result<(), ClientError> {
        let _: SuccessResponse = self
            .send_runtime(
                Method::DELETE,
                &format!("v1/devices/{device_id}"),
                &EmptyBody {},
            )
            .await?;
        Ok(())
    }

    pub(crate) async fn request_skill_key(
        &self,
        release: &ReleaseIdentity,
    ) -> Result<SkillDataKeyResponse, ClientError> {
        let session = self.store.load()?.ok_or_else(ClientError::auth_required)?;
        let device_id = if session.authority() == AuthAuthority::Legacy {
            session.device_id().to_string()
        } else {
            ACCOUNT_AUTHORIZATION_SCOPE.to_string()
        };
        let request = SkillKeyRequest {
            device_id: device_id.clone(),
            skill_id: release.skill_id.clone(),
            version: release.version.clone(),
            ciphertext_sha256: release.ciphertext_sha256.clone(),
            delivery: Some(catalyst_auth_protocol::SkillKeyDelivery::DataKey),
        };
        let response: SkillDataKeyResponse = self
            .send_runtime(Method::POST, "v1/private-skills/key", &request)
            .await?;
        if response.device_id != device_id
            || response.skill_id != release.skill_id
            || response.version != release.version
            || response.ciphertext_sha256 != release.ciphertext_sha256
        {
            return Err(ClientError::invalid_response());
        }
        Ok(response)
    }
}

#[derive(Serialize)]
struct RuntimeManagedCredentialsRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    device_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    credential_set_version: Option<u32>,
}

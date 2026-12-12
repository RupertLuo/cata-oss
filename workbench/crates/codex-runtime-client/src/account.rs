use catalyst_protocol::{
    AccountLoginParams, AccountLoginV2Params, AccountLoginV2Response,
    AccountPasswordResetCompleteParams, AccountPasswordResetStartParams,
    AccountQuotaStatusSnapshot, AccountRateLimitsReadSnapshot, AccountRedeemParams,
    AccountRegisterParams, AccountRegisterStartParams, AccountRegisterVerifyParams,
    AccountStatusMetricsSnapshot, AccountStatusResponse, AccountTokenUsageSnapshot,
    RateLimitSnapshot,
};
use serde::Serialize;
use serde::de::DeserializeOwned;

use crate::{CodexRuntimeSession, SessionError};

impl CodexRuntimeSession {
    pub async fn account_login(
        &self,
        params: AccountLoginParams,
    ) -> Result<AccountStatusResponse, SessionError> {
        self.account_request("catalyst/account/login", params).await
    }

    pub async fn account_register(
        &self,
        params: AccountRegisterParams,
    ) -> Result<AccountStatusResponse, SessionError> {
        self.account_request("catalyst/account/register", params)
            .await
    }

    pub async fn account_redeem(
        &self,
        params: AccountRedeemParams,
    ) -> Result<AccountStatusResponse, SessionError> {
        self.account_request("catalyst/account/redeem", params)
            .await
    }

    pub async fn account_logout(&self) -> Result<AccountStatusResponse, SessionError> {
        self.account_request("catalyst/account/logout", serde_json::json!({}))
            .await
    }

    pub async fn account_register_start(
        &self,
        params: AccountRegisterStartParams,
    ) -> Result<(), SessionError> {
        self.account_request("catalyst/account/registerStart", params)
            .await
    }

    pub async fn account_register_verify(
        &self,
        params: AccountRegisterVerifyParams,
    ) -> Result<(), SessionError> {
        self.account_request("catalyst/account/registerVerify", params)
            .await
    }

    pub async fn account_password_reset_start(
        &self,
        params: AccountPasswordResetStartParams,
    ) -> Result<(), SessionError> {
        self.account_request("catalyst/account/passwordResetStart", params)
            .await
    }

    pub async fn account_password_reset_complete(
        &self,
        params: AccountPasswordResetCompleteParams,
    ) -> Result<(), SessionError> {
        self.account_request("catalyst/account/passwordResetComplete", params)
            .await
    }

    pub async fn account_login_v2(
        &self,
        params: AccountLoginV2Params,
    ) -> Result<AccountLoginV2Response, SessionError> {
        self.account_request("catalyst/account/loginV2", params)
            .await
    }

    pub async fn account_status_metrics(
        &self,
    ) -> Result<AccountStatusMetricsSnapshot, SessionError> {
        let rate_limits = self.account_request::<_, AccountRateLimitsReadSnapshot>(
            "account/rateLimits/read",
            serde_json::json!({}),
        );
        let token_usage = self.account_request::<_, AccountTokenUsageSnapshot>(
            "account/usage/read",
            serde_json::json!({}),
        );
        let points = self.account_quota();
        let (rate_limits, token_usage, points) = tokio::join!(rate_limits, token_usage, points);
        match points {
            Ok(points) => Ok(AccountStatusMetricsSnapshot {
                rate_limits: rate_limits.map(|snapshot| snapshot.rate_limits).unwrap_or(
                    RateLimitSnapshot {
                        limit_id: None,
                        limit_name: None,
                        primary: None,
                        secondary: None,
                    },
                ),
                token_usage: token_usage.unwrap_or(AccountTokenUsageSnapshot {
                    lifetime_tokens: None,
                    daily_usage_buckets: None,
                }),
                points,
            }),
            Err(_) => Ok(AccountStatusMetricsSnapshot {
                rate_limits: rate_limits?.rate_limits,
                token_usage: token_usage?,
                points: AccountQuotaStatusSnapshot::Unavailable,
            }),
        }
    }

    pub async fn account_quota(&self) -> Result<AccountQuotaStatusSnapshot, SessionError> {
        self.account_request("catalyst/account/quota", serde_json::json!({}))
            .await
    }

    async fn account_request<P, R>(&self, method: &str, params: P) -> Result<R, SessionError>
    where
        P: Serialize,
        R: DeserializeOwned,
    {
        let params = serde_json::to_value(params).map_err(|_| SessionError::InvalidResponse)?;
        let response = self.client.request(method, params).await?;
        serde_json::from_value(response).map_err(|_| SessionError::InvalidResponse)
    }
}

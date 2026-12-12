use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountLoginParams {
    email: String,
    password: String,
}

impl AccountLoginParams {
    pub fn new(email: impl Into<String>, password: impl Into<String>) -> Self {
        Self {
            email: email.into(),
            password: password.into(),
        }
    }
}

impl fmt::Debug for AccountLoginParams {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AccountLoginParams")
            .field("email", &self.email)
            .field("password", &"[REDACTED]")
            .finish()
    }
}

#[derive(Clone, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountRegisterParams {
    name: String,
    email: String,
    password: String,
    invite_code: String,
}

impl AccountRegisterParams {
    pub fn new(
        name: impl Into<String>,
        email: impl Into<String>,
        password: impl Into<String>,
        invite_code: impl Into<String>,
    ) -> Self {
        Self {
            name: name.into(),
            email: email.into(),
            password: password.into(),
            invite_code: invite_code.into(),
        }
    }
}

impl fmt::Debug for AccountRegisterParams {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AccountRegisterParams")
            .field("name", &self.name)
            .field("email", &self.email)
            .field("password", &"[REDACTED]")
            .field("invite_code", &"[REDACTED]")
            .finish()
    }
}

#[derive(Clone, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountRedeemParams {
    invite_code: String,
}

impl AccountRedeemParams {
    pub fn new(invite_code: impl Into<String>) -> Self {
        Self {
            invite_code: invite_code.into(),
        }
    }
}

impl fmt::Debug for AccountRedeemParams {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AccountRedeemParams")
            .field("invite_code", &"[REDACTED]")
            .finish()
    }
}

#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct AccountRegisterStartParams {
    name: String,
    email: String,
    password: String,
}

impl AccountRegisterStartParams {
    pub fn new(
        name: impl Into<String>,
        email: impl Into<String>,
        password: impl Into<String>,
    ) -> Self {
        Self {
            name: name.into(),
            email: email.into(),
            password: password.into(),
        }
    }
}

impl fmt::Debug for AccountRegisterStartParams {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AccountRegisterStartParams")
            .field("name", &"[REDACTED]")
            .field("email", &"[REDACTED]")
            .field("password", &"[REDACTED]")
            .finish()
    }
}

#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct AccountRegisterVerifyParams {
    email: String,
    otp: String,
}

impl AccountRegisterVerifyParams {
    pub fn new(email: impl Into<String>, otp: impl Into<String>) -> Self {
        Self {
            email: email.into(),
            otp: otp.into(),
        }
    }
}

impl fmt::Debug for AccountRegisterVerifyParams {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AccountRegisterVerifyParams")
            .field("email", &"[REDACTED]")
            .field("otp", &"[REDACTED]")
            .finish()
    }
}

#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct AccountPasswordResetStartParams {
    email: String,
}

impl AccountPasswordResetStartParams {
    pub fn new(email: impl Into<String>) -> Self {
        Self {
            email: email.into(),
        }
    }
}

impl fmt::Debug for AccountPasswordResetStartParams {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AccountPasswordResetStartParams")
            .field("email", &"[REDACTED]")
            .finish()
    }
}

#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct AccountPasswordResetCompleteParams {
    email: String,
    otp: String,
    password: String,
}

impl AccountPasswordResetCompleteParams {
    pub fn new(
        email: impl Into<String>,
        otp: impl Into<String>,
        password: impl Into<String>,
    ) -> Self {
        Self {
            email: email.into(),
            otp: otp.into(),
            password: password.into(),
        }
    }
}

impl fmt::Debug for AccountPasswordResetCompleteParams {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AccountPasswordResetCompleteParams")
            .field("email", &"[REDACTED]")
            .field("otp", &"[REDACTED]")
            .field("password", &"[REDACTED]")
            .finish()
    }
}

#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct AccountLoginV2Params {
    email: String,
    password: String,
}

impl AccountLoginV2Params {
    pub fn new(email: impl Into<String>, password: impl Into<String>) -> Self {
        Self {
            email: email.into(),
            password: password.into(),
        }
    }
}

impl fmt::Debug for AccountLoginV2Params {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AccountLoginV2Params")
            .field("email", &"[REDACTED]")
            .field("password", &"[REDACTED]")
            .finish()
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct AccountLoginV2Response {
    pub authenticated: bool,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum AccountAccessState {
    Active,
    InviteRequired,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum AccountRoleSnapshot {
    User,
    Developer,
    Admin,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
pub struct AccountUserSnapshot {
    pub id: String,
    pub email: String,
    pub name: String,
    pub role: AccountRoleSnapshot,
}

#[derive(Clone, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AccountStatusResponse {
    pub authenticated: bool,
    #[serde(default)]
    pub code: Option<String>,
    #[serde(default)]
    pub user: Option<AccountUserSnapshot>,
    #[serde(default)]
    pub device_id: Option<String>,
    #[serde(default)]
    pub access: Option<AccountAccessState>,
    #[serde(default, deserialize_with = "deserialize_nullable_capabilities")]
    pub capabilities: Vec<String>,
}

impl fmt::Debug for AccountStatusResponse {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AccountStatusResponse")
            .field("authenticated", &self.authenticated)
            .field("code", &self.code)
            .field("user", &self.user.as_ref().map(|_| "[REDACTED]"))
            .field("device_id", &self.device_id.as_ref().map(|_| "[REDACTED]"))
            .field("access", &self.access)
            .field("capability_count", &self.capabilities.len())
            .finish()
    }
}

fn deserialize_nullable_capabilities<'de, D>(deserializer: D) -> Result<Vec<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<Vec<String>>::deserialize(deserializer)?.unwrap_or_default())
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RateLimitWindowSnapshot {
    pub used_percent: f64,
    #[serde(default)]
    pub window_duration_mins: Option<i64>,
    #[serde(default)]
    pub resets_at: Option<i64>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RateLimitSnapshot {
    #[serde(default)]
    pub limit_id: Option<String>,
    #[serde(default)]
    pub limit_name: Option<String>,
    #[serde(default)]
    pub primary: Option<RateLimitWindowSnapshot>,
    #[serde(default)]
    pub secondary: Option<RateLimitWindowSnapshot>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AccountRateLimitsReadSnapshot {
    pub rate_limits: RateLimitSnapshot,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AccountTokenUsageDailyBucketSnapshot {
    pub start_date: String,
    pub tokens: i64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AccountTokenUsageSnapshot {
    pub lifetime_tokens: Option<i64>,
    pub daily_usage_buckets: Option<Vec<AccountTokenUsageDailyBucketSnapshot>>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum AccountQuotaStatusSnapshot {
    Available {
        remaining_points: f64,
        granted_points: f64,
        resets_at: Option<i64>,
    },
    Unavailable,
}

impl<'de> Deserialize<'de> for AccountQuotaStatusSnapshot {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        #[derive(Deserialize)]
        #[serde(tag = "status", rename_all = "camelCase")]
        enum Wire {
            Available {
                #[serde(rename = "remainingPoints")]
                remaining_points: f64,
                #[serde(rename = "grantedPoints")]
                granted_points: f64,
                #[serde(rename = "resetsAt")]
                resets_at: Value,
            },
            Unavailable,
        }

        match Wire::deserialize(deserializer)? {
            Wire::Unavailable => Ok(Self::Unavailable),
            Wire::Available {
                remaining_points,
                granted_points,
                resets_at,
            } => {
                if !remaining_points.is_finite()
                    || remaining_points < 0.0
                    || !granted_points.is_finite()
                    || granted_points < 0.0
                {
                    return Err(serde::de::Error::custom("invalid quota points"));
                }
                let resets_at = if resets_at.is_null() {
                    None
                } else {
                    let value = resets_at
                        .as_i64()
                        .filter(|value| (0..=8_640_000_000_000_000).contains(value))
                        .ok_or_else(|| serde::de::Error::custom("invalid quota reset"))?;
                    Some(value)
                };
                Ok(Self::Available {
                    remaining_points,
                    granted_points,
                    resets_at,
                })
            }
        }
    }
}

impl<'de> Deserialize<'de> for AccountTokenUsageSnapshot {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Summary {
            #[serde(default)]
            lifetime_tokens: Option<i64>,
        }

        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Wire {
            summary: Summary,
            #[serde(default)]
            daily_usage_buckets: Option<Vec<AccountTokenUsageDailyBucketSnapshot>>,
        }

        let wire = Wire::deserialize(deserializer)?;
        Ok(Self {
            lifetime_tokens: wire.summary.lifetime_tokens,
            daily_usage_buckets: wire.daily_usage_buckets,
        })
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AccountStatusMetricsSnapshot {
    pub rate_limits: RateLimitSnapshot,
    pub token_usage: AccountTokenUsageSnapshot,
    pub points: AccountQuotaStatusSnapshot,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AccountNotification {
    RateLimitsUpdated,
}

impl AccountNotification {
    pub fn decode(
        method: &str,
        _params: Value,
    ) -> Result<Option<Self>, AccountProtocolDecodeError> {
        match method {
            "account/rateLimits/updated" => Ok(Some(Self::RateLimitsUpdated)),
            _ => Ok(None),
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct AccountProtocolDecodeError;

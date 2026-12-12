use std::fmt;

use serde::{Deserialize, Serialize};

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountLoginRequest {
    email: String,
    password: String,
}

impl AccountLoginRequest {
    pub fn into_parts(self) -> (String, String) {
        (self.email, self.password)
    }
}

impl fmt::Debug for AccountLoginRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AccountLoginRequest")
            .field("email", &"[REDACTED]")
            .field("password", &"[REDACTED]")
            .finish()
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountRegisterRequest {
    name: String,
    email: String,
    password: String,
    invite_code: String,
}

impl AccountRegisterRequest {
    pub fn into_parts(self) -> (String, String, String, String) {
        (self.name, self.email, self.password, self.invite_code)
    }
}

impl fmt::Debug for AccountRegisterRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AccountRegisterRequest")
            .field("name", &"[REDACTED]")
            .field("email", &"[REDACTED]")
            .field("password", &"[REDACTED]")
            .field("invite_code", &"[REDACTED]")
            .finish()
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountRedeemRequest {
    invite_code: String,
}

impl AccountRedeemRequest {
    pub fn into_invite_code(self) -> String {
        self.invite_code
    }
}

impl fmt::Debug for AccountRedeemRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AccountRedeemRequest")
            .field("invite_code", &"[REDACTED]")
            .finish()
    }
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct AccountRegisterStartRequest {
    name: String,
    email: String,
    password: String,
}

impl AccountRegisterStartRequest {
    pub fn into_parts(self) -> (String, String, String) {
        (self.name, self.email, self.password)
    }
}

impl fmt::Debug for AccountRegisterStartRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AccountRegisterStartRequest")
            .field("name", &"[REDACTED]")
            .field("email", &"[REDACTED]")
            .field("password", &"[REDACTED]")
            .finish()
    }
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct AccountRegisterVerifyRequest {
    email: String,
    otp: String,
}

impl AccountRegisterVerifyRequest {
    pub fn into_parts(self) -> (String, String) {
        (self.email, self.otp)
    }
}

impl fmt::Debug for AccountRegisterVerifyRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AccountRegisterVerifyRequest")
            .field("email", &"[REDACTED]")
            .field("otp", &"[REDACTED]")
            .finish()
    }
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct AccountPasswordResetStartRequest {
    email: String,
}

impl AccountPasswordResetStartRequest {
    pub fn into_email(self) -> String {
        self.email
    }
}

impl fmt::Debug for AccountPasswordResetStartRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AccountPasswordResetStartRequest")
            .field("email", &"[REDACTED]")
            .finish()
    }
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct AccountPasswordResetCompleteRequest {
    email: String,
    otp: String,
    password: String,
}

impl AccountPasswordResetCompleteRequest {
    pub fn into_parts(self) -> (String, String, String) {
        (self.email, self.otp, self.password)
    }
}

impl fmt::Debug for AccountPasswordResetCompleteRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AccountPasswordResetCompleteRequest")
            .field("email", &"[REDACTED]")
            .field("otp", &"[REDACTED]")
            .field("password", &"[REDACTED]")
            .finish()
    }
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct AccountLoginV2Request {
    email: String,
    password: String,
}

impl AccountLoginV2Request {
    pub fn into_parts(self) -> (String, String) {
        (self.email, self.password)
    }
}

impl fmt::Debug for AccountLoginV2Request {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AccountLoginV2Request")
            .field("email", &"[REDACTED]")
            .field("password", &"[REDACTED]")
            .finish()
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RateLimitWindowResource {
    pub used_percent: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window_duration_mins: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resets_at: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", tag = "status")]
pub enum RateLimitStatusResource {
    Available {
        primary: Option<RateLimitWindowResource>,
        secondary: Option<RateLimitWindowResource>,
    },
    Unavailable,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsageDailyBucketResource {
    pub start_date: String,
    pub tokens: i64,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", tag = "status")]
pub enum TokenUsageStatusResource {
    Available {
        #[serde(rename = "lifetimeTokens", skip_serializing_if = "Option::is_none")]
        lifetime_tokens: Option<i64>,
        #[serde(rename = "dailyUsageBuckets", skip_serializing_if = "Option::is_none")]
        daily_usage_buckets: Option<Vec<TokenUsageDailyBucketResource>>,
    },
    Unavailable,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", tag = "status")]
pub enum PointsUsageStatusResource {
    Available {
        #[serde(rename = "remainingPoints")]
        remaining_points: f64,
        #[serde(rename = "grantedPoints")]
        granted_points: f64,
        #[serde(rename = "resetsAt")]
        resets_at: Option<i64>,
    },
    Unavailable,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountUsageResource {
    pub rate_limits: RateLimitStatusResource,
    pub token_usage: TokenUsageStatusResource,
    pub points: PointsUsageStatusResource,
}

impl AccountUsageResource {
    pub const fn unavailable() -> Self {
        Self {
            rate_limits: RateLimitStatusResource::Unavailable,
            token_usage: TokenUsageStatusResource::Unavailable,
            points: PointsUsageStatusResource::Unavailable,
        }
    }
}

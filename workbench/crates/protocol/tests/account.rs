use catalyst_protocol::{
    AccountAccessState, AccountLoginParams, AccountLoginV2Params, AccountLoginV2Response,
    AccountNotification, AccountPasswordResetCompleteParams, AccountPasswordResetStartParams,
    AccountQuotaStatusSnapshot, AccountRedeemParams, AccountRegisterParams,
    AccountRegisterStartParams, AccountRegisterVerifyParams, AccountRoleSnapshot,
    AccountStatusMetricsSnapshot, AccountStatusResponse,
};

#[test]
fn account_mutation_params_match_wire_and_redact_secrets() {
    let login = AccountLoginParams::new("user@example.com", "password-secret");
    assert_eq!(
        serde_json::to_value(&login).unwrap(),
        serde_json::json!({"email": "user@example.com", "password": "password-secret"})
    );
    assert!(!format!("{login:?}").contains("password-secret"));

    let register = AccountRegisterParams::new(
        "User",
        "user@example.com",
        "password-secret",
        "invite-secret",
    );
    assert_eq!(
        serde_json::to_value(&register).unwrap(),
        serde_json::json!({
            "name": "User",
            "email": "user@example.com",
            "password": "password-secret",
            "inviteCode": "invite-secret"
        })
    );
    let debug = format!("{register:?}");
    assert!(!debug.contains("password-secret"));
    assert!(!debug.contains("invite-secret"));

    let redeem = AccountRedeemParams::new("invite-secret");
    assert_eq!(
        serde_json::to_value(&redeem).unwrap(),
        serde_json::json!({"inviteCode": "invite-secret"})
    );
    assert!(!format!("{redeem:?}").contains("invite-secret"));
}

#[test]
fn better_auth_account_contract_is_exact_strict_and_secret_free_in_debug() {
    let register_start =
        AccountRegisterStartParams::new("User", "user@example.com", "register-password-secret");
    let register_verify =
        AccountRegisterVerifyParams::new("user@example.com", "register-otp-secret");
    let password_reset_start = AccountPasswordResetStartParams::new("user@example.com");
    let password_reset_complete = AccountPasswordResetCompleteParams::new(
        "user@example.com",
        "reset-otp-secret",
        "reset-password-secret",
    );
    let login_v2 = AccountLoginV2Params::new("user@example.com", "login-password-secret");

    assert_eq!(
        serde_json::to_value(&register_start).unwrap(),
        serde_json::json!({
            "name": "User",
            "email": "user@example.com",
            "password": "register-password-secret"
        })
    );
    assert_eq!(
        serde_json::to_value(&register_verify).unwrap(),
        serde_json::json!({"email": "user@example.com", "otp": "register-otp-secret"})
    );
    assert_eq!(
        serde_json::to_value(&password_reset_start).unwrap(),
        serde_json::json!({"email": "user@example.com"})
    );
    assert_eq!(
        serde_json::to_value(&password_reset_complete).unwrap(),
        serde_json::json!({
            "email": "user@example.com",
            "otp": "reset-otp-secret",
            "password": "reset-password-secret"
        })
    );
    assert_eq!(
        serde_json::to_value(&login_v2).unwrap(),
        serde_json::json!({"email": "user@example.com", "password": "login-password-secret"})
    );

    let debug =
        format!("{register_start:?}{register_verify:?}{password_reset_complete:?}{login_v2:?}");
    for secret in [
        "register-password-secret",
        "register-otp-secret",
        "reset-otp-secret",
        "reset-password-secret",
        "login-password-secret",
    ] {
        assert!(!debug.contains(secret));
    }

    for forbidden in [
        "invite",
        "inviteCode",
        "attemptId",
        "deviceId",
        "deviceLabel",
        "devicePublicKey",
        "devicePrivateKey",
    ] {
        let mut value = serde_json::json!({
            "name": "User",
            "email": "user@example.com",
            "password": "secret"
        });
        value[forbidden] = serde_json::json!("forbidden");
        assert!(serde_json::from_value::<AccountRegisterStartParams>(value).is_err());
    }
    assert!(
        serde_json::from_value::<AccountRegisterVerifyParams>(serde_json::json!({
            "email": "user@example.com", "otp": "123456", "unknown": true
        }))
        .is_err()
    );
    assert!(
        serde_json::from_value::<AccountPasswordResetStartParams>(serde_json::json!({
            "email": "user@example.com", "unknown": true
        }))
        .is_err()
    );
    assert!(
        serde_json::from_value::<AccountPasswordResetCompleteParams>(serde_json::json!({
            "email": "user@example.com", "otp": "123456", "password": "secret", "unknown": true
        }))
        .is_err()
    );
    assert!(
        serde_json::from_value::<AccountLoginV2Params>(serde_json::json!({
            "email": "user@example.com", "password": "secret", "unknown": true
        }))
        .is_err()
    );

    assert_eq!(
        serde_json::to_value(AccountLoginV2Response {
            authenticated: true,
        })
        .unwrap(),
        serde_json::json!({"authenticated": true})
    );
}

#[test]
fn better_auth_account_debug_redacts_all_pii_and_secrets() {
    let debug = format!(
        "{:?}{:?}{:?}{:?}{:?}",
        AccountRegisterStartParams::new(
            "name=private-name",
            "email=register-start@example.invalid",
            "password=register-start-secret",
        ),
        AccountRegisterVerifyParams::new(
            "email=register-verify@example.invalid",
            "otp=register-secret",
        ),
        AccountPasswordResetStartParams::new("email=reset-start@example.invalid"),
        AccountPasswordResetCompleteParams::new(
            "email=reset-complete@example.invalid",
            "otp=reset-secret",
            "password=reset-secret",
        ),
        AccountLoginV2Params::new("email=login@example.invalid", "password=login-secret",),
    );

    for sentinel in ["name=", "email=", "password=", "otp="] {
        assert!(!debug.contains(sentinel), "leaked {sentinel}: {debug}");
    }
}

#[test]
fn full_account_status_deserializes_authoritative_public_metadata() {
    let status: AccountStatusResponse = serde_json::from_value(serde_json::json!({
        "authenticated": true,
        "user": {
            "id": "user-1",
            "email": "user@example.com",
            "name": "User",
            "role": "developer"
        },
        "deviceId": "device-1",
        "access": "active",
        "capabilities": ["privateSkills"]
    }))
    .unwrap();
    assert!(status.authenticated);
    assert_eq!(status.access, Some(AccountAccessState::Active));
    let user = status.user.as_ref().unwrap();
    assert_eq!(user.id, "user-1");
    assert_eq!(user.email, "user@example.com");
    assert_eq!(user.name, "User");
    assert_eq!(user.role, AccountRoleSnapshot::Developer);
    assert_eq!(status.device_id.as_deref(), Some("device-1"));
    assert_eq!(status.capabilities, vec!["privateSkills"]);
    let debug = format!("{status:?}");
    assert!(!debug.contains("user@example.com"));
    assert!(!debug.contains("device-1"));
}

#[test]
fn minimal_signed_out_status_remains_compatible() {
    let status: AccountStatusResponse = serde_json::from_value(serde_json::json!({
        "authenticated": false,
        "code": "AUTH_REQUIRED"
    }))
    .unwrap();
    assert!(!status.authenticated);
    assert!(status.user.is_none());
    assert!(status.device_id.is_none());
    assert!(status.access.is_none());
    assert!(status.capabilities.is_empty());
}

#[test]
fn nullable_capabilities_reduce_to_an_empty_public_list() {
    let status: AccountStatusResponse = serde_json::from_value(serde_json::json!({
        "authenticated": false,
        "capabilities": null
    }))
    .unwrap();
    assert!(status.capabilities.is_empty());
}

#[test]
fn account_metrics_preserve_zero_and_nullable_native_status() {
    let metrics: AccountStatusMetricsSnapshot = serde_json::from_value(serde_json::json!({
        "rateLimits": {
            "limitId": "codex",
            "limitName": "Codex",
            "primary": {
                "usedPercent": 0.0,
                "windowDurationMins": 300,
                "resetsAt": 1783651200
            },
            "secondary": null,
            "credits": {"hasCredits": true, "unlimited": false, "balance": "secret"}
        },
        "tokenUsage": {
            "summary": {
                "lifetimeTokens": 0,
                "peakDailyTokens": null,
                "longestRunningTurnSec": null,
                "currentStreakDays": null,
                "longestStreakDays": null
            },
            "dailyUsageBuckets": [{"startDate": "2026-07-10", "tokens": 0}]
        },
        "points": {
            "status": "available",
            "remainingPoints": 6820.0,
            "grantedPoints": 10000.0,
            "resetsAt": 1787587200000_i64
        }
    }))
    .unwrap();

    let primary = metrics.rate_limits.primary.as_ref().unwrap();
    assert_eq!(primary.used_percent, 0.0);
    assert_eq!(primary.window_duration_mins, Some(300));
    assert_eq!(primary.resets_at, Some(1_783_651_200));
    assert!(metrics.rate_limits.secondary.is_none());
    assert_eq!(metrics.token_usage.lifetime_tokens, Some(0));
    assert_eq!(
        metrics.token_usage.daily_usage_buckets.as_ref().unwrap()[0].tokens,
        0
    );
    assert!(!format!("{metrics:?}").contains("secret"));
    assert_eq!(
        metrics.points,
        AccountQuotaStatusSnapshot::Available {
            remaining_points: 6_820.0,
            granted_points: 10_000.0,
            resets_at: Some(1_787_587_200_000),
        }
    );
}

#[test]
fn malformed_available_quota_projection_is_rejected() {
    for value in [
        serde_json::json!({
            "status": "available",
            "remainingPoints": -1.0,
            "grantedPoints": 1000.0,
            "resetsAt": null
        }),
        serde_json::json!({
            "status": "available",
            "remainingPoints": 1000.0,
            "grantedPoints": 1000.0
        }),
        serde_json::json!({
            "status": "available",
            "remainingPoints": 1000.0,
            "grantedPoints": 1000.0,
            "resetsAt": 8_640_000_000_000_001_i64
        }),
    ] {
        assert!(serde_json::from_value::<AccountQuotaStatusSnapshot>(value).is_err());
    }
}

#[test]
fn explicit_unavailable_quota_projection_decodes() {
    assert_eq!(
        serde_json::from_value::<AccountQuotaStatusSnapshot>(serde_json::json!({
            "status": "unavailable"
        }))
        .unwrap(),
        AccountQuotaStatusSnapshot::Unavailable
    );
}

#[test]
fn sparse_rate_limit_notification_is_only_an_invalidation_marker() {
    assert_eq!(
        AccountNotification::decode(
            "account/rateLimits/updated",
            serde_json::json!({
                "rateLimits": {
                    "limitId": null,
                    "limitName": null,
                    "primary": {"usedPercent": 0.0, "windowDurationMins": null, "resetsAt": null},
                    "secondary": null,
                    "credits": null,
                    "individualLimit": null,
                    "planType": null,
                    "rateLimitReachedType": null
                }
            }),
        )
        .unwrap(),
        Some(AccountNotification::RateLimitsUpdated)
    );
    assert_eq!(
        AccountNotification::decode("thread/started", serde_json::json!({})).unwrap(),
        None
    );
}

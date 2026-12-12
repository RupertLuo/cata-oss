use std::time::Duration;

use catalyst_codex_runtime_client::{CodexRuntimeSession, RpcConnection, SessionConfig};
use catalyst_protocol::{
    AccountAccessState, AccountLoginParams, AccountLoginV2Params,
    AccountPasswordResetCompleteParams, AccountPasswordResetStartParams, AccountRedeemParams,
    AccountRegisterParams, AccountRegisterStartParams, AccountRegisterVerifyParams,
    DesktopArchitecture, DesktopPlatform, ProtocolIdentity,
};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream};

type Lines = tokio::io::Lines<BufReader<tokio::io::ReadHalf<DuplexStream>>>;
type Writer = tokio::io::WriteHalf<DuplexStream>;

async fn read(lines: &mut Lines) -> Value {
    serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap()
}

async fn respond(writer: &mut Writer, id: &Value, result: Value) {
    writer
        .write_all(format!("{}\n", json!({"id": id, "result": result})).as_bytes())
        .await
        .unwrap();
}

async fn respond_error(writer: &mut Writer, id: &Value) {
    writer
        .write_all(
            format!(
                "{}\n",
                json!({"id": id, "error": {"code": -32601, "message": "Method not found"}})
            )
            .as_bytes(),
        )
        .await
        .unwrap();
}

async fn initialized_session() -> (CodexRuntimeSession, Writer, Lines) {
    let identity = ProtocolIdentity::pinned();
    let (client_io, server_io) = tokio::io::duplex(128 * 1024);
    let (client_read, client_write) = tokio::io::split(client_io);
    let (server_read, mut server_write) = tokio::io::split(server_io);
    let (client, _events) = RpcConnection::from_io(client_read, client_write);
    let task = tokio::spawn(CodexRuntimeSession::initialize(
        client,
        SessionConfig::new(
            "0.1.0",
            DesktopPlatform::Windows,
            DesktopArchitecture::X64,
            vec!["nativeCodexThreads".to_string()],
        ),
    ));
    let mut lines = BufReader::new(server_read).lines();
    let initialize = read(&mut lines).await;
    respond(
        &mut server_write,
        &initialize["id"],
        json!({"userAgent": "test"}),
    )
    .await;
    let _initialized = read(&mut lines).await;
    let handshake = read(&mut lines).await;
    respond(
        &mut server_write,
        &handshake["id"],
        json!({
            "appServerVersion": identity.catalyst_package_version,
            "codexRevision": identity.codex_revision,
            "minimumProtocolVersion": identity.private_protocol_version,
            "maximumProtocolVersion": identity.private_protocol_version,
            "capabilities": ["nativeCodexThreads", "catalystPrivateRpc"],
            "schemaDigest": identity.schema_digest
        }),
    )
    .await;
    (task.await.unwrap().unwrap(), server_write, lines)
}

fn active_status(name: &str) -> Value {
    json!({
        "authenticated": true,
        "user": {
            "id": "user-1", "email": "user@example.com",
            "name": name, "role": "user"
        },
        "deviceId": "device-1",
        "access": "active",
        "capabilities": ["privateSkills"]
    })
}

#[tokio::test]
async fn account_mutations_use_exact_methods_and_return_authoritative_status() {
    let (session, mut writer, mut lines) = initialized_session().await;

    let login = tokio::spawn({
        let session = session.clone();
        async move {
            session
                .account_login(AccountLoginParams::new(
                    "user@example.com",
                    "password-secret",
                ))
                .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/account/login");
    assert_eq!(
        request["params"],
        json!({"email": "user@example.com", "password": "password-secret"})
    );
    respond(&mut writer, &request["id"], active_status("Login User")).await;
    let status = login.await.unwrap().unwrap();
    assert_eq!(status.access, Some(AccountAccessState::Active));
    assert_eq!(status.user.unwrap().name, "Login User");

    let register = tokio::spawn({
        let session = session.clone();
        async move {
            session
                .account_register(AccountRegisterParams::new(
                    "Register User",
                    "user@example.com",
                    "password-secret",
                    "invite-secret",
                ))
                .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/account/register");
    assert_eq!(request["params"]["inviteCode"], "invite-secret");
    respond(&mut writer, &request["id"], active_status("Register User")).await;
    assert_eq!(
        register.await.unwrap().unwrap().user.unwrap().name,
        "Register User"
    );

    let redeem = tokio::spawn({
        let session = session.clone();
        async move {
            session
                .account_redeem(AccountRedeemParams::new("invite-secret"))
                .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/account/redeem");
    assert_eq!(request["params"], json!({"inviteCode": "invite-secret"}));
    respond(&mut writer, &request["id"], active_status("Redeemed User")).await;
    assert_eq!(
        redeem.await.unwrap().unwrap().user.unwrap().name,
        "Redeemed User"
    );

    let logout = tokio::spawn({
        let session = session.clone();
        async move { session.account_logout().await }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/account/logout");
    assert_eq!(request["params"], json!({}));
    respond(
        &mut writer,
        &request["id"],
        json!({"authenticated": false, "code": "AUTH_REQUIRED"}),
    )
    .await;
    assert!(!logout.await.unwrap().unwrap().authenticated);
}

#[tokio::test]
async fn better_auth_account_commands_use_exact_methods_and_minimal_responses() {
    let (session, mut writer, mut lines) = initialized_session().await;

    let register_start = tokio::spawn({
        let session = session.clone();
        async move {
            session
                .account_register_start(AccountRegisterStartParams::new(
                    "User",
                    "user@example.com",
                    "register-password-secret",
                ))
                .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/account/registerStart");
    assert_eq!(
        request["params"],
        json!({
            "name": "User",
            "email": "user@example.com",
            "password": "register-password-secret"
        })
    );
    respond(&mut writer, &request["id"], Value::Null).await;
    register_start.await.unwrap().unwrap();

    let register_verify = tokio::spawn({
        let session = session.clone();
        async move {
            session
                .account_register_verify(AccountRegisterVerifyParams::new(
                    "user@example.com",
                    "register-otp-secret",
                ))
                .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/account/registerVerify");
    assert_eq!(
        request["params"],
        json!({"email": "user@example.com", "otp": "register-otp-secret"})
    );
    respond(&mut writer, &request["id"], Value::Null).await;
    register_verify.await.unwrap().unwrap();

    let password_reset_start = tokio::spawn({
        let session = session.clone();
        async move {
            session
                .account_password_reset_start(AccountPasswordResetStartParams::new(
                    "user@example.com",
                ))
                .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/account/passwordResetStart");
    assert_eq!(request["params"], json!({"email": "user@example.com"}));
    respond(&mut writer, &request["id"], Value::Null).await;
    password_reset_start.await.unwrap().unwrap();

    let password_reset_complete = tokio::spawn({
        let session = session.clone();
        async move {
            session
                .account_password_reset_complete(AccountPasswordResetCompleteParams::new(
                    "user@example.com",
                    "reset-otp-secret",
                    "reset-password-secret",
                ))
                .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/account/passwordResetComplete");
    assert_eq!(
        request["params"],
        json!({
            "email": "user@example.com",
            "otp": "reset-otp-secret",
            "password": "reset-password-secret"
        })
    );
    respond(&mut writer, &request["id"], Value::Null).await;
    password_reset_complete.await.unwrap().unwrap();

    let login_v2 = tokio::spawn({
        let session = session.clone();
        async move {
            session
                .account_login_v2(AccountLoginV2Params::new(
                    "user@example.com",
                    "login-password-secret",
                ))
                .await
        }
    });
    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/account/loginV2");
    assert_eq!(
        request["params"],
        json!({"email": "user@example.com", "password": "login-password-secret"})
    );
    respond(&mut writer, &request["id"], json!({"authenticated": true})).await;
    let response = login_v2.await.unwrap().unwrap();
    assert!(response.authenticated);
    assert_eq!(
        serde_json::to_value(response).unwrap(),
        json!({"authenticated": true})
    );
}

#[tokio::test]
async fn better_auth_account_command_cancellation_and_transport_failure_follow_rpc_semantics() {
    let (session, mut writer, mut lines) = initialized_session().await;
    let cancelled = tokio::spawn({
        let session = session.clone();
        async move {
            session
                .account_login_v2(AccountLoginV2Params::new(
                    "user@example.com",
                    "login-password-secret",
                ))
                .await
        }
    });
    let request = read(&mut lines).await;
    cancelled.abort();
    assert!(cancelled.await.unwrap_err().is_cancelled());
    respond(&mut writer, &request["id"], json!({"authenticated": true})).await;

    let failed = tokio::spawn(async move {
        session
            .account_password_reset_start(AccountPasswordResetStartParams::new("user@example.com"))
            .await
    });
    let _request = read(&mut lines).await;
    drop(writer);
    drop(lines);
    let error = tokio::time::timeout(Duration::from_secs(1), failed)
        .await
        .expect("transport closure must release the account request")
        .unwrap()
        .unwrap_err();
    assert!(matches!(
        error,
        catalyst_codex_runtime_client::SessionError::Transport(_)
    ));
}

#[tokio::test]
async fn account_metrics_join_native_reads_with_the_private_quota_projection() {
    let (session, mut writer, mut lines) = initialized_session().await;
    let read_metrics = tokio::spawn(async move { session.account_status_metrics().await });

    let first = read(&mut lines).await;
    let second = read(&mut lines).await;
    let methods = [
        first["method"].as_str().unwrap(),
        second["method"].as_str().unwrap(),
    ];
    assert!(methods.contains(&"account/rateLimits/read"));
    assert!(methods.contains(&"account/usage/read"));
    assert_eq!(first["params"], json!({}));
    assert_eq!(second["params"], json!({}));

    for request in [&second, &first] {
        let result = match request["method"].as_str().unwrap() {
            "account/rateLimits/read" => json!({
                "rateLimits": {
                    "limitId": "codex",
                    "limitName": "Codex",
                    "primary": {"usedPercent": 0.0, "windowDurationMins": 300, "resetsAt": 1783651200},
                    "secondary": null,
                    "credits": null,
                    "individualLimit": null,
                    "planType": null,
                    "rateLimitReachedType": null
                },
                "rateLimitsByLimitId": null,
                "rateLimitResetCredits": null
            }),
            "account/usage/read" => json!({
                "summary": {
                    "lifetimeTokens": 0,
                    "peakDailyTokens": null,
                    "longestRunningTurnSec": null,
                    "currentStreakDays": null,
                    "longestStreakDays": null
                },
                "dailyUsageBuckets": [{"startDate": "2026-07-10", "tokens": 0}]
            }),
            method => panic!("unexpected method {method}"),
        };
        respond(&mut writer, &request["id"], result).await;
    }
    let quota = read(&mut lines).await;
    assert_eq!(quota["method"], "catalyst/account/quota");
    assert_eq!(quota["params"], json!({}));
    respond(
        &mut writer,
        &quota["id"],
        json!({
            "status": "available",
            "remainingPoints": 6820.0,
            "grantedPoints": 10000.0,
            "resetsAt": 1787587200000_i64
        }),
    )
    .await;

    let metrics = read_metrics.await.unwrap().unwrap();
    assert_eq!(metrics.rate_limits.primary.unwrap().used_percent, 0.0);
    assert_eq!(metrics.token_usage.lifetime_tokens, Some(0));
    assert_eq!(
        metrics.token_usage.daily_usage_buckets.unwrap()[0].tokens,
        0
    );
    assert_eq!(
        metrics.points,
        catalyst_protocol::AccountQuotaStatusSnapshot::Available {
            remaining_points: 6_820.0,
            granted_points: 10_000.0,
            resets_at: Some(1_787_587_200_000),
        }
    );
}

#[tokio::test]
async fn unsupported_quota_method_does_not_discard_native_metrics() {
    let (session, mut writer, mut lines) = initialized_session().await;
    let read_metrics = tokio::spawn(async move { session.account_status_metrics().await });

    for _ in 0..2 {
        let request = read(&mut lines).await;
        match request["method"].as_str().unwrap() {
            "account/rateLimits/read" => {
                respond(
                    &mut writer,
                    &request["id"],
                    json!({"rateLimits": {"primary": null, "secondary": null}}),
                )
                .await
            }
            "account/usage/read" => {
                respond(
                    &mut writer,
                    &request["id"],
                    json!({"summary": {"lifetimeTokens": 7}, "dailyUsageBuckets": null}),
                )
                .await
            }
            method => panic!("unexpected method {method}"),
        }
    }
    let quota = read(&mut lines).await;
    assert_eq!(quota["method"], "catalyst/account/quota");
    respond_error(&mut writer, &quota["id"]).await;

    let metrics = read_metrics.await.unwrap().unwrap();
    assert_eq!(metrics.token_usage.lifetime_tokens, Some(7));
    assert_eq!(
        metrics.points,
        catalyst_protocol::AccountQuotaStatusSnapshot::Unavailable
    );
}

#[tokio::test]
async fn native_metric_failures_do_not_hide_the_private_quota() {
    let (session, mut writer, mut lines) = initialized_session().await;
    let read_metrics = tokio::spawn(async move { session.account_status_metrics().await });

    let mut requests = Vec::new();
    for _ in 0..3 {
        requests.push(
            tokio::time::timeout(Duration::from_millis(100), read(&mut lines))
                .await
                .expect("quota must be requested alongside native metrics"),
        );
    }
    for request in requests {
        match request["method"].as_str().unwrap() {
            "account/rateLimits/read" | "account/usage/read" => {
                respond_error(&mut writer, &request["id"]).await
            }
            "catalyst/account/quota" => {
                respond(
                    &mut writer,
                    &request["id"],
                    json!({
                        "status": "available",
                        "remainingPoints": 750.0,
                        "grantedPoints": 1000.0,
                        "resetsAt": null
                    }),
                )
                .await
            }
            method => panic!("unexpected method {method}"),
        }
    }

    let metrics = read_metrics.await.unwrap().unwrap();
    assert_eq!(metrics.rate_limits.primary, None);
    assert_eq!(metrics.token_usage.lifetime_tokens, None);
    assert_eq!(
        metrics.points,
        catalyst_protocol::AccountQuotaStatusSnapshot::Available {
            remaining_points: 750.0,
            granted_points: 1000.0,
            resets_at: None,
        }
    );
}

#[tokio::test]
async fn private_quota_can_be_read_without_loading_native_metrics() {
    let (session, mut writer, mut lines) = initialized_session().await;
    let read_quota = tokio::spawn(async move { session.account_quota().await });

    let request = read(&mut lines).await;
    assert_eq!(request["method"], "catalyst/account/quota");
    assert_eq!(request["params"], json!({}));
    respond(
        &mut writer,
        &request["id"],
        json!({
            "status": "available",
            "remainingPoints": 42.5,
            "grantedPoints": 1000.0,
            "resetsAt": null
        }),
    )
    .await;

    assert_eq!(
        read_quota.await.unwrap().unwrap(),
        catalyst_protocol::AccountQuotaStatusSnapshot::Available {
            remaining_points: 42.5,
            granted_points: 1000.0,
            resets_at: None,
        }
    );
}

use std::collections::BTreeSet;

use catalyst_auth_protocol::AccessState;
use catalyst_auth_protocol::AccountRole;
use catalyst_auth_protocol::AuthErrorCode;
use catalyst_auth_protocol::CapabilitiesResponse;
use catalyst_auth_protocol::DeviceStatus;
use catalyst_auth_protocol::DeviceSummary;
use catalyst_auth_protocol::DevicesResponse;
use catalyst_auth_protocol::ErrorResponse;
use catalyst_auth_protocol::LoginRequest;
use catalyst_auth_protocol::LoginResponse;
use catalyst_auth_protocol::ManagedCredentialEntry;
use catalyst_auth_protocol::ManagedCredentialsRequest;
use catalyst_auth_protocol::ManagedCredentialsResponse;
use catalyst_auth_protocol::QuotaBalance;
use catalyst_auth_protocol::QuotaResponse;
use catalyst_auth_protocol::RedeemRequest;
use catalyst_auth_protocol::RedeemResponse;
use catalyst_auth_protocol::RegisterRequest;
use catalyst_auth_protocol::SkillDataKeyResponse;
use catalyst_auth_protocol::SkillKeyRequest;
use catalyst_auth_protocol::SkillKeyResponse;
use catalyst_auth_protocol::UserSummary;
use catalyst_auth_protocol::VerifyRequest;
use catalyst_auth_protocol::VerifyResponse;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::json;

#[test]
fn quota_response_has_a_stable_json_shape_and_round_trips() {
    assert_round_trip(
        QuotaResponse {
            ok: true,
            quota: QuotaBalance {
                remaining_points: 6_820.0,
                granted_points: 10_000.0,
                resets_at: Some(1_787_587_200_000),
            },
        },
        json!({
            "ok": true,
            "quota": {
                "remaining_points": 6820.0,
                "granted_points": 10000.0,
                "resets_at": 1_787_587_200_000_i64,
            }
        }),
    );
}

#[test]
fn managed_credentials_request_omits_legacy_version_and_encodes_explicit_v2() {
    assert_eq!(
        serde_json::to_value(ManagedCredentialsRequest {
            device_id: "device-1".into(),
            credential_set_version: None,
        })
        .unwrap(),
        json!({"device_id": "device-1"})
    );
    assert_eq!(
        serde_json::to_value(ManagedCredentialsRequest {
            device_id: "device-1".into(),
            credential_set_version: Some(2),
        })
        .unwrap(),
        json!({"device_id": "device-1", "credential_set_version": 2})
    );
}

#[test]
fn managed_credentials_redact_debug_and_round_trip() {
    let marker = "managed-provider-secret-marker";
    let response = ManagedCredentialsResponse {
        ok: true,
        credentials: vec![ManagedCredentialEntry {
            provider_id: "deepseek".to_string(),
            value: marker.to_string(),
        }],
        credential_set_id: None,
        ttl_seconds: None,
    };

    assert!(!format!("{response:?}").contains(marker));
    let encoded = serde_json::to_value(&response).unwrap();
    assert_eq!(encoded["credentials"][0]["value"], marker);
    assert!(encoded.get("credential_set_id").is_none());
    assert!(encoded.get("ttl_seconds").is_none());
    assert_eq!(
        serde_json::from_value::<ManagedCredentialsResponse>(encoded).unwrap(),
        response
    );

    let mut versioned = response;
    versioned.credential_set_id = Some(42);
    versioned.ttl_seconds = Some(300);
    let encoded = serde_json::to_value(versioned).unwrap();
    assert_eq!(encoded["credential_set_id"], 42);
    assert_eq!(encoded["ttl_seconds"], 300);
}

#[test]
fn authorization_dtos_have_stable_json_shapes_and_round_trip() {
    let user = UserSummary {
        id: "ib-user-42".to_string(),
        email: "user@example.com".to_string(),
        name: "Research User".to_string(),
        role: AccountRole::Admin,
        status: "active".to_string(),
    };
    let capabilities = BTreeSet::from([
        "catalyst.access".to_string(),
        "skill.evidence-draft".to_string(),
    ]);

    assert_round_trip(
        LoginRequest {
            email: "user@example.com".to_string(),
            password: "password-marker".to_string(),
            device_public_key: "device-public-key".to_string(),
            device_label: "Catalyst on WORKSTATION".to_string(),
        },
        json!({
            "email": "user@example.com",
            "password": "password-marker",
            "device_public_key": "device-public-key",
            "device_label": "Catalyst on WORKSTATION"
        }),
    );
    assert_round_trip(
        RegisterRequest {
            attempt_id: "attempt-1".to_string(),
            invite_code: "invite-marker".to_string(),
            email: "user@example.com".to_string(),
            password: "password-marker".to_string(),
            name: "Research User".to_string(),
            device_public_key: "device-public-key".to_string(),
            device_label: "Catalyst on WORKSTATION".to_string(),
        },
        json!({
            "attempt_id": "attempt-1",
            "invite_code": "invite-marker",
            "email": "user@example.com",
            "password": "password-marker",
            "name": "Research User",
            "device_public_key": "device-public-key",
            "device_label": "Catalyst on WORKSTATION"
        }),
    );
    assert_round_trip(
        LoginResponse {
            ok: true,
            session_token: "session-token-marker".to_string(),
            user: user.clone(),
            device_id: "device-1".to_string(),
            access: AccessState::Active,
            capabilities: capabilities.clone(),
        },
        json!({
            "ok": true,
            "session_token": "session-token-marker",
            "user": {
                "id": "ib-user-42",
                "email": "user@example.com",
                "name": "Research User",
                "role": "admin",
                "status": "active"
            },
            "device_id": "device-1",
            "access": "active",
            "capabilities": ["catalyst.access", "skill.evidence-draft"]
        }),
    );
    assert_round_trip(
        RedeemRequest {
            invite_code: "invite-marker".to_string(),
        },
        json!({"invite_code": "invite-marker"}),
    );
    assert_round_trip(
        RedeemResponse {
            ok: true,
            access: AccessState::Active,
            capabilities: capabilities.clone(),
        },
        json!({
            "ok": true,
            "access": "active",
            "capabilities": ["catalyst.access", "skill.evidence-draft"]
        }),
    );
    assert_round_trip(
        VerifyRequest {
            device_id: "device-1".to_string(),
        },
        json!({"device_id": "device-1"}),
    );
    assert_round_trip(
        VerifyResponse {
            ok: true,
            user,
            device_id: "device-1".to_string(),
            access: AccessState::Active,
            capabilities: capabilities.clone(),
        },
        json!({
            "ok": true,
            "user": {
                "id": "ib-user-42",
                "email": "user@example.com",
                "name": "Research User",
                "role": "admin",
                "status": "active"
            },
            "device_id": "device-1",
            "access": "active",
            "capabilities": ["catalyst.access", "skill.evidence-draft"]
        }),
    );
    assert_round_trip(
        CapabilitiesResponse {
            ok: true,
            capabilities,
        },
        json!({
            "ok": true,
            "capabilities": ["catalyst.access", "skill.evidence-draft"]
        }),
    );
    assert_round_trip(
        DevicesResponse {
            ok: true,
            devices: vec![DeviceSummary {
                device_id: "device-1".to_string(),
                label: "Catalyst on WORKSTATION".to_string(),
                status: DeviceStatus::Active,
                created_at: "2026-07-02T00:00:00Z".to_string(),
                last_verified_at: Some("2026-07-02T01:00:00Z".to_string()),
            }],
        },
        json!({
            "ok": true,
            "devices": [{
                "device_id": "device-1",
                "label": "Catalyst on WORKSTATION",
                "status": "active",
                "created_at": "2026-07-02T00:00:00Z",
                "last_verified_at": "2026-07-02T01:00:00Z"
            }]
        }),
    );
    // A request with no `delivery` is what clients built before bundle format 4
    // send, and it must stay wire-identical so the server keeps answering them
    // with the legacy envelope.
    assert_round_trip(
        SkillKeyRequest {
            device_id: "device-1".to_string(),
            skill_id: "evidence-draft".to_string(),
            version: "1.0.0".to_string(),
            ciphertext_sha256: "ab".repeat(32),
            delivery: None,
        },
        json!({
            "device_id": "device-1",
            "skill_id": "evidence-draft",
            "version": "1.0.0",
            "ciphertext_sha256": "ab".repeat(32)
        }),
    );
    assert_round_trip(
        SkillKeyRequest {
            device_id: "device-1".to_string(),
            skill_id: "evidence-draft".to_string(),
            version: "1.0.0".to_string(),
            ciphertext_sha256: "ab".repeat(32),
            delivery: Some(catalyst_auth_protocol::SkillKeyDelivery::DataKey),
        },
        json!({
            "device_id": "device-1",
            "skill_id": "evidence-draft",
            "version": "1.0.0",
            "ciphertext_sha256": "ab".repeat(32),
            "delivery": "data-key"
        }),
    );
    assert_round_trip(
        catalyst_auth_protocol::SkillDataKeyResponse {
            ok: true,
            device_id: "device-1".to_string(),
            skill_id: "evidence-draft".to_string(),
            version: "1.0.0".to_string(),
            ciphertext_sha256: "ab".repeat(32),
            required_capability: "skill.evidence-draft".to_string(),
            data_key: "HR0dHR0dHR0dHR0dHR0dHR0dHR0dHR0dHR0dHR0dHR0".to_string(),
        },
        json!({
            "ok": true,
            "device_id": "device-1",
            "skill_id": "evidence-draft",
            "version": "1.0.0",
            "ciphertext_sha256": "ab".repeat(32),
            "required_capability": "skill.evidence-draft",
            "data_key": "HR0dHR0dHR0dHR0dHR0dHR0dHR0dHR0dHR0dHR0dHR0"
        }),
    );
    assert_round_trip(
        SkillKeyResponse {
            ok: true,
            suite: "DHKEM(X25519,HKDF-SHA256)/HKDF-SHA256/ChaCha20Poly1305".to_string(),
            key_id: "device-1".to_string(),
            device_id: "device-1".to_string(),
            skill_id: "evidence-draft".to_string(),
            version: "1.0.0".to_string(),
            ciphertext_sha256: "ab".repeat(32),
            required_capability: "skill.evidence-draft".to_string(),
            encapsulated_key: "encapsulated".to_string(),
            ciphertext: "ciphertext".to_string(),
        },
        json!({
            "ok": true,
            "suite": "DHKEM(X25519,HKDF-SHA256)/HKDF-SHA256/ChaCha20Poly1305",
            "key_id": "device-1",
            "device_id": "device-1",
            "skill_id": "evidence-draft",
            "version": "1.0.0",
            "ciphertext_sha256": "ab".repeat(32),
            "required_capability": "skill.evidence-draft",
            "encapsulated_key": "encapsulated",
            "ciphertext": "ciphertext"
        }),
    );
}

#[test]
fn access_and_error_enums_have_stable_wire_values() {
    assert_eq!(
        serde_json::to_value(AccessState::InviteRequired).unwrap(),
        json!("invite_required")
    );
    assert_eq!(
        serde_json::to_value(DeviceStatus::Revoked).unwrap(),
        json!("revoked")
    );

    let expected = [
        (AuthErrorCode::InvalidRequest, "INVALID_REQUEST"),
        (AuthErrorCode::InvalidCredentials, "INVALID_CREDENTIALS"),
        (
            AuthErrorCode::InvalidOrExpiredCode,
            "INVALID_OR_EXPIRED_CODE",
        ),
        (AuthErrorCode::RateLimited, "RATE_LIMITED"),
        (AuthErrorCode::ActivationIncomplete, "ACTIVATION_INCOMPLETE"),
        (AuthErrorCode::AuthRequired, "AUTH_REQUIRED"),
        (
            AuthErrorCode::AuthServerUnavailable,
            "AUTH_SERVER_UNAVAILABLE",
        ),
        (
            AuthErrorCode::IbIdentityUnavailable,
            "IB_IDENTITY_UNAVAILABLE",
        ),
        (
            AuthErrorCode::CatalystAccessDenied,
            "CATALYST_ACCESS_DENIED",
        ),
        (AuthErrorCode::AccountRevoked, "ACCOUNT_REVOKED"),
        (AuthErrorCode::RegistrationConflict, "REGISTRATION_CONFLICT"),
        (AuthErrorCode::InviteInvalid, "INVITE_INVALID"),
        (AuthErrorCode::InviteExpired, "INVITE_EXPIRED"),
        (AuthErrorCode::InviteRedeemed, "INVITE_REDEEMED"),
        (AuthErrorCode::DeviceKeyInvalid, "DEVICE_KEY_INVALID"),
        (AuthErrorCode::DeviceNotBound, "DEVICE_NOT_BOUND"),
        (AuthErrorCode::DeviceRevoked, "DEVICE_REVOKED"),
        (AuthErrorCode::CapabilityDenied, "CAPABILITY_DENIED"),
        (AuthErrorCode::PointsExhausted, "POINTS_EXHAUSTED"),
        (
            AuthErrorCode::SkillReleaseMismatch,
            "SKILL_RELEASE_MISMATCH",
        ),
        (AuthErrorCode::SkillKeyUnavailable, "SKILL_KEY_UNAVAILABLE"),
        (
            AuthErrorCode::SkillBundleCorrupted,
            "SKILL_BUNDLE_CORRUPTED",
        ),
        (
            AuthErrorCode::SkillResourceNotFound,
            "SKILL_RESOURCE_NOT_FOUND",
        ),
        (
            AuthErrorCode::SkillTempCleanupFailed,
            "SKILL_TEMP_CLEANUP_FAILED",
        ),
    ];
    for (code, wire) in expected {
        assert_eq!(serde_json::to_value(code).unwrap(), json!(wire));
    }

    let error = ErrorResponse::new(AuthErrorCode::CapabilityDenied, "Capability denied.");
    assert_eq!(
        serde_json::to_value(error).unwrap(),
        json!({"ok": false, "code": "CAPABILITY_DENIED", "message": "Capability denied."})
    );
}

#[test]
fn debug_output_redacts_password_invitation_and_session_token() {
    let login = LoginRequest {
        email: "user@example.com".to_string(),
        password: "PASSWORD-MARKER-91C4".to_string(),
        device_public_key: "public-key".to_string(),
        device_label: "device".to_string(),
    };
    let register = RegisterRequest {
        attempt_id: "attempt".to_string(),
        invite_code: "INVITE-MARKER-2D77".to_string(),
        email: "user@example.com".to_string(),
        password: "PASSWORD-MARKER-91C4".to_string(),
        name: "User".to_string(),
        device_public_key: "public-key".to_string(),
        device_label: "device".to_string(),
    };
    let response = LoginResponse {
        ok: true,
        session_token: "TOKEN-MARKER-A184".to_string(),
        user: UserSummary {
            id: "user".to_string(),
            email: "user@example.com".to_string(),
            name: "User".to_string(),
            role: AccountRole::User,
            status: "active".to_string(),
        },
        device_id: "device".to_string(),
        access: AccessState::Active,
        capabilities: BTreeSet::new(),
    };
    let redeem = RedeemRequest {
        invite_code: "INVITE-MARKER-2D77".to_string(),
    };

    let rendered = format!("{login:?} {register:?} {response:?} {redeem:?}");
    for secret in [
        "PASSWORD-MARKER-91C4",
        "INVITE-MARKER-2D77",
        "TOKEN-MARKER-A184",
    ] {
        assert!(!rendered.contains(secret));
    }
    assert!(rendered.matches("[REDACTED]").count() >= 5);
}

#[test]
fn better_auth_requests_use_exact_camel_case_wire_contracts_and_redact_secrets() {
    use catalyst_auth_protocol::PasswordResetCompleteRequest;
    use catalyst_auth_protocol::PasswordResetStartRequest;
    use catalyst_auth_protocol::RegistrationStartRequest;
    use catalyst_auth_protocol::RegistrationVerifyRequest;

    let registration = RegistrationStartRequest {
        email: "new@example.com".to_string(),
        password: "PASSWORD-SECRET-MARKER".to_string(),
        name: "New User".to_string(),
    };
    assert_eq!(
        serde_json::to_value(&registration).unwrap(),
        json!({"email": "new@example.com", "password": "PASSWORD-SECRET-MARKER", "name": "New User"})
    );
    let verification = RegistrationVerifyRequest {
        email: "new@example.com".to_string(),
        otp: "OTP-SECRET-MARKER".to_string(),
    };
    assert_eq!(
        serde_json::to_value(&verification).unwrap(),
        json!({"email": "new@example.com", "otp": "OTP-SECRET-MARKER"})
    );
    let reset_start = PasswordResetStartRequest {
        email: "new@example.com".to_string(),
    };
    assert_eq!(
        serde_json::to_value(&reset_start).unwrap(),
        json!({"email": "new@example.com"})
    );
    let reset_complete = PasswordResetCompleteRequest {
        email: "new@example.com".to_string(),
        otp: "RESET-SECRET-MARKER".to_string(),
        password: "NEW-PASSWORD-SECRET-MARKER".to_string(),
    };
    assert_eq!(
        serde_json::to_value(&reset_complete).unwrap(),
        json!({"email": "new@example.com", "otp": "RESET-SECRET-MARKER", "password": "NEW-PASSWORD-SECRET-MARKER"})
    );

    let rendered = format!("{registration:?} {verification:?} {reset_complete:?}");
    for secret in [
        "PASSWORD-SECRET-MARKER",
        "OTP-SECRET-MARKER",
        "RESET-SECRET-MARKER",
        "NEW-PASSWORD-SECRET-MARKER",
    ] {
        assert!(!rendered.contains(secret));
    }
}

#[test]
fn skill_data_key_response_debug_redacts_sensitive_fields_without_changing_json() {
    let response = SkillDataKeyResponse {
        ok: true,
        device_id: "device-debug-marker".to_string(),
        skill_id: "skill-debug-marker".to_string(),
        version: "version-debug-marker".to_string(),
        ciphertext_sha256: "digest-debug-marker".to_string(),
        required_capability: "capability-debug-marker".to_string(),
        data_key: "DATA-KEY-SECRET-MARKER-734A".to_string(),
    };

    assert_eq!(
        format!("{response:?}"),
        "SkillDataKeyResponse { ok: true, device_id: \"device-debug-marker\", skill_id: \"skill-debug-marker\", version: \"version-debug-marker\", ciphertext_sha256: \"digest-debug-marker\", required_capability: \"capability-debug-marker\", data_key: \"[REDACTED]\" }"
    );
    assert_eq!(
        serde_json::to_value(response).unwrap()["data_key"],
        "DATA-KEY-SECRET-MARKER-734A"
    );
}

fn assert_round_trip<T>(value: T, expected: serde_json::Value)
where
    T: Serialize + DeserializeOwned + PartialEq + std::fmt::Debug,
{
    assert_eq!(serde_json::to_value(&value).unwrap(), expected);
    assert_eq!(serde_json::from_value::<T>(expected).unwrap(), value);
}

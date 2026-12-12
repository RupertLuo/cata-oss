use catalyst_auth_protocol::{
    DesktopRelease, ReleaseValidationError, ScopedFeedUrl, UpdateArchitecture, UpdateChannel,
    UpdateCheckRequest, UpdatePlatform, WindowsReleaseStatus, WindowsSigningPolicy,
};
use serde_json::json;

#[test]
fn update_contract_has_a_stable_shape_and_redacts_the_scoped_feed() {
    let release = release();
    let encoded = serde_json::to_value(&release).unwrap();

    assert_eq!(
        encoded,
        json!({
            "release_id": "release-1",
            "version": "1.2.0",
            "channel": "internal",
            "app_id": "com.ruipul.catalyst",
            "platform": "win32",
            "arch": "x64",
            "mandatory": false,
            "minimum_supported_version": "1.0.0",
            "rollout_percentage": 25,
            "release_notes": "Safer updates",
            "feed_url": "https://updates.example.test/feed?token=secret-marker",
            "token_expires_at": 2_000,
            "asset_length": 42,
            "asset_sha512": "a".repeat(128),
            "asset_sha256": "b".repeat(64),
            "signing_subject": "unsigned-internal",
            "release_status": "windows-complete",
            "source_commit": "c".repeat(40),
            "manifest_length": 1024,
            "manifest_sha256": "d".repeat(64),
            "manifest_key_id": "desktop-release-root-2026-01",
            "manifest_signature": "signed-manifest-fixture",
            "signing_policy": "unsigned-internal"
        })
    );
    assert!(!format!("{release:?}").contains("secret-marker"));
    assert!(
        serde_json::from_value::<DesktopRelease>(json!({
            "release_id": "release-1",
            "version": "1.2.0",
            "channel": "internal",
            "app_id": "com.ruipul.catalyst",
            "platform": "win32",
            "arch": "x64",
            "mandatory": false,
            "minimum_supported_version": "1.0.0",
            "rollout_percentage": 25,
            "release_notes": "Safer updates",
            "feed_url": "https://updates.example.test/feed?token=secret-marker",
            "token_expires_at": 2_000,
            "asset_length": 42,
            "asset_sha512": "a".repeat(128),
            "asset_sha256": "b".repeat(64),
            "signing_subject": "unsigned-internal",
            "release_status": "windows-complete",
            "source_commit": "c".repeat(40),
            "manifest_length": 1024,
            "manifest_sha256": "d".repeat(64),
            "manifest_key_id": "desktop-release-root-2026-01",
            "manifest_signature": "signed-manifest-fixture",
            "signing_policy": "unsigned-internal",
            "unexpected": true
        }))
        .is_err()
    );
}

#[test]
fn client_validation_rejects_mismatches_expiry_and_downgrades() {
    let current_request = request("1.1.0");
    assert_eq!(release().validate_for(&current_request, 1_999), Ok(()));

    let mut wrong_app = release();
    wrong_app.app_id = "other.app".to_string();
    assert_eq!(
        wrong_app.validate_for(&current_request, 1_999),
        Err(ReleaseValidationError::WrongAppId)
    );

    let mut expired = release();
    expired.token_expires_at = 1_999;
    assert_eq!(
        expired.validate_for(&current_request, 1_999),
        Err(ReleaseValidationError::ExpiredCredential)
    );

    assert_eq!(
        release().validate_for(&request("2.0.0"), 1_999),
        Err(ReleaseValidationError::Downgrade)
    );

    let mut prerelease = release();
    prerelease.version = "1.2.0-beta.1".to_string();
    assert_eq!(
        prerelease.validate_for(&current_request, 1_999),
        Err(ReleaseValidationError::UnstableVersion)
    );
}

#[test]
fn first_release_accepts_only_stable_win32_x64_requests() {
    let base = json!({
        "current_version": "1.0.0",
        "channel": "internal",
        "platform": "win32",
        "arch": "x64",
        "app_id": "com.ruipul.catalyst",
        "anonymous_device_id": "bucket-key"
    });
    assert!(serde_json::from_value::<UpdateCheckRequest>(base.clone()).is_ok());
    for (field, unsupported) in [
        ("channel", "beta"),
        ("platform", "darwin"),
        ("arch", "arm64"),
    ] {
        let mut invalid = base.clone();
        invalid[field] = json!(unsupported);
        assert!(serde_json::from_value::<UpdateCheckRequest>(invalid).is_err());
    }
    let mut unknown = base;
    unknown["extra"] = json!(true);
    assert!(serde_json::from_value::<UpdateCheckRequest>(unknown).is_err());
}

fn request(current_version: &str) -> UpdateCheckRequest {
    UpdateCheckRequest {
        current_version: current_version.to_string(),
        channel: UpdateChannel::Internal,
        platform: UpdatePlatform::Win32,
        arch: UpdateArchitecture::X64,
        app_id: "com.ruipul.catalyst".to_string(),
        anonymous_device_id: "device-bucket-key".to_string(),
    }
}

fn release() -> DesktopRelease {
    DesktopRelease {
        release_id: "release-1".to_string(),
        version: "1.2.0".to_string(),
        channel: UpdateChannel::Internal,
        app_id: "com.ruipul.catalyst".to_string(),
        platform: UpdatePlatform::Win32,
        arch: UpdateArchitecture::X64,
        mandatory: false,
        minimum_supported_version: "1.0.0".to_string(),
        rollout_percentage: 25,
        release_notes: "Safer updates".to_string(),
        feed_url: ScopedFeedUrl::new("https://updates.example.test/feed?token=secret-marker"),
        token_expires_at: 2_000,
        asset_length: 42,
        asset_sha512: "a".repeat(128),
        asset_sha256: "b".repeat(64),
        signing_subject: "unsigned-internal".to_string(),
        release_status: WindowsReleaseStatus::WindowsComplete,
        source_commit: "c".repeat(40),
        manifest_length: 1024,
        manifest_sha256: "d".repeat(64),
        manifest_key_id: "desktop-release-root-2026-01".to_string(),
        manifest_signature: "signed-manifest-fixture".to_string(),
        signing_policy: WindowsSigningPolicy::UnsignedInternal,
    }
}

#[test]
fn unsigned_internal_is_accepted_only_on_the_internal_windows_channel() {
    assert_eq!(release().validate_for(&request("1.1.0"), 1_999), Ok(()));

    let mut stable = release();
    stable.channel = UpdateChannel::Stable;
    let mut stable_request = request("1.1.0");
    stable_request.channel = UpdateChannel::Stable;
    assert_eq!(
        stable.validate_for(&stable_request, 1_999),
        Err(ReleaseValidationError::InvalidSigningPolicy)
    );

    let mut malformed_manifest = release();
    malformed_manifest.manifest_sha256 = "e".repeat(63);
    assert_eq!(
        malformed_manifest.validate_for(&request("1.1.0"), 1_999),
        Err(ReleaseValidationError::InvalidManifestIdentity)
    );
}

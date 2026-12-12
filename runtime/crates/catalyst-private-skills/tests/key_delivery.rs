use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use catalyst_private_skills::DeviceKeyBinding;
use catalyst_private_skills::DevicePrivateKey;
use catalyst_private_skills::KekRing;
use catalyst_private_skills::ReleaseIdentity;
use catalyst_private_skills::SkillDataKey;
use catalyst_private_skills::generate_device_keypair;
use catalyst_private_skills::open_device_key;
use catalyst_private_skills::seal_device_key;
use secrecy::ExposeSecret;
use secrecy::SecretString;

#[test]
fn deployment_kek_wraps_keys_with_release_identity_as_authenticated_data() {
    let secret_marker = [0x5a; 32];
    let ring = KekRing::from_active_base64url(
        "kek-2026-07",
        &SecretString::from(URL_SAFE_NO_PAD.encode(secret_marker)),
    )
    .unwrap();
    let identity = release();
    let key = SkillDataKey::from_bytes([0x23; 32]);
    let wrapped = ring.wrap(&identity, &key).unwrap();
    let opened = ring.unwrap(&identity, &wrapped).unwrap();

    assert_eq!(opened.fingerprint(), key.fingerprint());
    let mut changed = identity.clone();
    changed.version = "2.0.0".to_string();
    assert!(ring.unwrap(&changed, &wrapped).is_err());
    assert!(!format!("{ring:?}").contains(&URL_SAFE_NO_PAD.encode(secret_marker)));
}

#[test]
fn device_envelope_binds_user_device_release_and_capability() {
    let (private_key, public_key) = generate_device_keypair().unwrap();
    let encoded_private_key = private_key.to_base64url();
    let restored_private_key = DevicePrivateKey::from_base64url(&encoded_private_key).unwrap();
    let binding = DeviceKeyBinding {
        user_id: "user-1".to_string(),
        device_id: "device-1".to_string(),
        release: release(),
        required_capability: "skill.evidence-draft".to_string(),
    };
    let key = SkillDataKey::from_bytes([0x34; 32]);
    let envelope = seal_device_key(&public_key, &binding, &key).unwrap();
    let opened = open_device_key(&restored_private_key, &binding, &envelope).unwrap();

    assert_eq!(opened.fingerprint(), key.fingerprint());
    let mut changed = binding.clone();
    changed.required_capability = "skill.other".to_string();
    assert!(open_device_key(&private_key, &changed, &envelope).is_err());
    assert!(format!("{private_key:?}").contains("[REDACTED]"));
    assert!(!format!("{private_key:?}").contains(encoded_private_key.expose_secret()));
}

fn release() -> ReleaseIdentity {
    ReleaseIdentity {
        skill_id: "evidence-draft".to_string(),
        version: "1.0.0".to_string(),
        ciphertext_sha256: "a".repeat(64),
    }
}

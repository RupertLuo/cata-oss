use catalyst_private_skills::DeviceKeyBinding;
use catalyst_private_skills::DeviceKeyEnvelope;
use catalyst_private_skills::DevicePrivateKey;
use catalyst_private_skills::SkillDataKey;
use catalyst_private_skills::open_device_key;
use secrecy::SecretString;

const VECTOR: &str =
    include_str!("../../../contracts/catalyst-skill-auth/test-vectors/device-envelope-v1.json");

#[test]
fn rust_client_opens_node_device_envelope() {
    let fixture: serde_json::Value = serde_json::from_str(VECTOR).unwrap();
    let private_key = DevicePrivateKey::from_base64url(&SecretString::from(
        fixture["device_private_key"].as_str().unwrap().to_string(),
    ))
    .unwrap();
    assert_eq!(
        private_key.public_key().unwrap(),
        fixture["device_public_key"].as_str().unwrap()
    );

    let binding: DeviceKeyBinding = serde_json::from_value(fixture["binding"].clone()).unwrap();
    let envelope: DeviceKeyEnvelope = serde_json::from_value(fixture["envelope"].clone()).unwrap();
    let opened = open_device_key(&private_key, &binding, &envelope).unwrap();
    let expected = SkillDataKey::from_bytes([29_u8; 32]);

    assert_eq!(opened.fingerprint(), expected.fingerprint());
}

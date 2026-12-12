use std::fmt;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hpke::Deserializable;
use hpke::Kem as KemTrait;
use hpke::OpModeR;
use hpke::OpModeS;
use hpke::Serializable;
use hpke::aead::ChaCha20Poly1305;
use hpke::kdf::HkdfSha256;
use hpke::kem::X25519HkdfSha256;
use secrecy::ExposeSecret;
use secrecy::SecretString;
use serde::Deserialize;
use serde::Serialize;
use zeroize::Zeroizing;

use crate::PrivateSkillError;
use crate::ReleaseIdentity;
use crate::SkillDataKey;

type Kem = X25519HkdfSha256;
type Kdf = HkdfSha256;
type Aead = ChaCha20Poly1305;

/// Retained only for the transition: releases packed before format 4 still have
/// their data keys delivered inside a device-sealed envelope. New releases carry
/// the data key directly, so this whole module retires once every client has
/// moved off the envelope response.
pub const HPKE_SUITE_ID: &str = "DHKEM(X25519,HKDF-SHA256)/HKDF-SHA256/ChaCha20Poly1305";

pub struct DevicePrivateKey(Zeroizing<Vec<u8>>);

impl DevicePrivateKey {
    pub fn from_base64url(encoded: &SecretString) -> Result<Self, PrivateSkillError> {
        let bytes = Zeroizing::new(
            URL_SAFE_NO_PAD
                .decode(encoded.expose_secret())
                .map_err(|_| {
                    PrivateSkillError::ReleaseKey("invalid device private key encoding")
                })?,
        );
        <Kem as KemTrait>::PrivateKey::from_bytes(&bytes)
            .map_err(|_| PrivateSkillError::ReleaseKey("invalid device private key"))?;
        Ok(Self(Zeroizing::new(bytes.to_vec())))
    }

    pub fn to_base64url(&self) -> SecretString {
        SecretString::from(URL_SAFE_NO_PAD.encode(self.0.as_slice()))
    }

    pub fn public_key(&self) -> Result<String, PrivateSkillError> {
        let private_key = <Kem as KemTrait>::PrivateKey::from_bytes(&self.0)
            .map_err(|_| PrivateSkillError::ReleaseKey("invalid device private key"))?;
        Ok(URL_SAFE_NO_PAD.encode(Kem::sk_to_pk(&private_key).to_bytes()))
    }
}

impl fmt::Debug for DevicePrivateKey {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("DevicePrivateKey([REDACTED])")
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DeviceKeyBinding {
    pub user_id: String,
    pub device_id: String,
    pub release: ReleaseIdentity,
    pub required_capability: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DeviceKeyEnvelope {
    pub suite: String,
    pub encapsulated_key: String,
    pub ciphertext: String,
}

pub fn generate_device_keypair() -> Result<(DevicePrivateKey, String), PrivateSkillError> {
    let mut rng = rand::rng();
    let (private_key, public_key) = Kem::gen_keypair(&mut rng);
    Ok((
        DevicePrivateKey(Zeroizing::new(private_key.to_bytes().to_vec())),
        URL_SAFE_NO_PAD.encode(public_key.to_bytes()),
    ))
}

pub fn seal_device_key(
    encoded_public_key: &str,
    binding: &DeviceKeyBinding,
    data_key: &SkillDataKey,
) -> Result<DeviceKeyEnvelope, PrivateSkillError> {
    validate_binding(binding)?;
    let public_key_bytes = URL_SAFE_NO_PAD
        .decode(encoded_public_key)
        .map_err(|_| PrivateSkillError::ReleaseKey("invalid device public key encoding"))?;
    let public_key = <Kem as KemTrait>::PublicKey::from_bytes(&public_key_bytes)
        .map_err(|_| PrivateSkillError::ReleaseKey("invalid device public key"))?;
    let encoded_binding = device_binding(binding)?;
    let info = domain_separated(b"catalyst-device-hpke-info-v1", &encoded_binding);
    let aad = domain_separated(b"catalyst-device-hpke-aad-v1", &encoded_binding);
    let mut rng = rand::rng();
    let (encapsulated_key, mut context) =
        hpke::setup_sender::<Aead, Kdf, Kem, _>(&OpModeS::Base, &public_key, &info, &mut rng)
            .map_err(|_| PrivateSkillError::ReleaseKey("device HPKE sender setup failed"))?;
    let ciphertext = context
        .seal(data_key.as_bytes(), &aad)
        .map_err(|_| PrivateSkillError::ReleaseKey("device HPKE seal failed"))?;
    Ok(DeviceKeyEnvelope {
        suite: HPKE_SUITE_ID.to_string(),
        encapsulated_key: URL_SAFE_NO_PAD.encode(encapsulated_key.to_bytes()),
        ciphertext: URL_SAFE_NO_PAD.encode(ciphertext),
    })
}

pub fn open_device_key(
    private_key: &DevicePrivateKey,
    binding: &DeviceKeyBinding,
    envelope: &DeviceKeyEnvelope,
) -> Result<SkillDataKey, PrivateSkillError> {
    validate_binding(binding)?;
    if envelope.suite != HPKE_SUITE_ID {
        return Err(PrivateSkillError::ReleaseKey("device HPKE suite mismatch"));
    }
    let private_key = <Kem as KemTrait>::PrivateKey::from_bytes(&private_key.0)
        .map_err(|_| PrivateSkillError::ReleaseKey("invalid device private key"))?;
    let encapsulated_key_bytes = URL_SAFE_NO_PAD
        .decode(&envelope.encapsulated_key)
        .map_err(|_| PrivateSkillError::ReleaseKey("invalid device encapsulated key encoding"))?;
    let encapsulated_key = <Kem as KemTrait>::EncappedKey::from_bytes(&encapsulated_key_bytes)
        .map_err(|_| PrivateSkillError::ReleaseKey("invalid device encapsulated key"))?;
    let ciphertext = URL_SAFE_NO_PAD
        .decode(&envelope.ciphertext)
        .map_err(|_| PrivateSkillError::ReleaseKey("invalid device ciphertext encoding"))?;
    let encoded_binding = device_binding(binding)?;
    let info = domain_separated(b"catalyst-device-hpke-info-v1", &encoded_binding);
    let aad = domain_separated(b"catalyst-device-hpke-aad-v1", &encoded_binding);
    let mut context = hpke::setup_receiver::<Aead, Kdf, Kem>(
        &OpModeR::Base,
        &private_key,
        &encapsulated_key,
        &info,
    )
    .map_err(|_| PrivateSkillError::ReleaseKey("device HPKE receiver setup failed"))?;
    let plaintext = Zeroizing::new(
        context
            .open(&ciphertext, &aad)
            .map_err(|_| PrivateSkillError::ReleaseKey("device envelope authentication failed"))?,
    );
    let bytes: [u8; 32] = plaintext
        .as_slice()
        .try_into()
        .map_err(|_| PrivateSkillError::ReleaseKey("invalid device data key length"))?;
    Ok(SkillDataKey::from_bytes(bytes))
}

fn validate_binding(binding: &DeviceKeyBinding) -> Result<(), PrivateSkillError> {
    if binding.user_id.trim().is_empty()
        || binding.device_id.trim().is_empty()
        || binding.required_capability.trim().is_empty()
        || binding.release.skill_id.trim().is_empty()
        || binding.release.version.trim().is_empty()
        || binding.release.ciphertext_sha256.trim().is_empty()
    {
        return Err(PrivateSkillError::ReleaseKey(
            "device key binding is incomplete",
        ));
    }
    Ok(())
}

fn device_binding(binding: &DeviceKeyBinding) -> Result<Vec<u8>, PrivateSkillError> {
    #[derive(Serialize)]
    struct Binding<'a> {
        domain: &'static str,
        suite: &'static str,
        binding: &'a DeviceKeyBinding,
    }
    serde_json::to_vec(&Binding {
        domain: "catalyst-private-skill-device-key-v1",
        suite: HPKE_SUITE_ID,
        binding,
    })
    .map_err(|_| PrivateSkillError::ReleaseKey("failed to encode device key binding"))
}

fn domain_separated(domain: &[u8], binding: &[u8]) -> Vec<u8> {
    let mut value = Vec::with_capacity(domain.len() + 1 + binding.len());
    value.extend_from_slice(domain);
    value.push(0);
    value.extend_from_slice(binding);
    value
}

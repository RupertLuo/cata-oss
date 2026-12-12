use std::collections::BTreeMap;
use std::fmt;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chacha20poly1305::KeyInit;
use chacha20poly1305::XChaCha20Poly1305;
use chacha20poly1305::XNonce;
use chacha20poly1305::aead::Aead;
use chacha20poly1305::aead::Payload;
use chacha20poly1305::aead::rand_core::CryptoRngCore;
use rand_core::OsRng;
use rand_core::RngCore;
use secrecy::ExposeSecret;
use secrecy::SecretString;
use serde::Deserialize;
use serde::Serialize;
use zeroize::Zeroizing;

use crate::PrivateSkillError;
use crate::ReleaseIdentity;

pub(crate) const PAYLOAD_ALGORITHM: &str = "XChaCha20-Poly1305";

pub struct SkillDataKey(Zeroizing<[u8; 32]>);

impl SkillDataKey {
    pub fn from_bytes(bytes: [u8; 32]) -> Self {
        Self(Zeroizing::new(bytes))
    }

    pub(crate) fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }

    pub fn fingerprint(&self) -> String {
        use sha2::Digest;

        hex::encode(sha2::Sha256::digest(self.as_bytes()))
    }

    #[cfg(test)]
    pub fn expose_for_test(&self) -> &[u8; 32] {
        self.as_bytes()
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WrappedSkillDataKey {
    pub kek_id: String,
    pub nonce: [u8; 24],
    pub ciphertext: Vec<u8>,
}

pub struct KekRing {
    active_id: String,
    keys: BTreeMap<String, Zeroizing<[u8; 32]>>,
}

impl KekRing {
    pub fn from_active_base64url(
        key_id: impl Into<String>,
        encoded_key: &SecretString,
    ) -> Result<Self, PrivateSkillError> {
        let key_id = key_id.into();
        if key_id.trim().is_empty() {
            return Err(PrivateSkillError::Crypto("KEK ID must not be empty"));
        }
        let key = decode_kek(encoded_key)?;
        Ok(Self {
            active_id: key_id.clone(),
            keys: BTreeMap::from([(key_id, Zeroizing::new(key))]),
        })
    }

    pub fn add_decryption_key(
        &mut self,
        key_id: impl Into<String>,
        encoded_key: &SecretString,
    ) -> Result<(), PrivateSkillError> {
        let key_id = key_id.into();
        if key_id.trim().is_empty() || self.keys.contains_key(&key_id) {
            return Err(PrivateSkillError::Crypto("invalid KEK ID"));
        }
        self.keys
            .insert(key_id, Zeroizing::new(decode_kek(encoded_key)?));
        Ok(())
    }

    pub fn wrap(
        &self,
        release: &ReleaseIdentity,
        data_key: &SkillDataKey,
    ) -> Result<WrappedSkillDataKey, PrivateSkillError> {
        let key = self
            .keys
            .get(&self.active_id)
            .ok_or(PrivateSkillError::Crypto("active KEK is unavailable"))?;
        let cipher = XChaCha20Poly1305::new_from_slice(key.as_ref())
            .map_err(|_| PrivateSkillError::Crypto("invalid KEK"))?;
        let mut nonce = [0_u8; 24];
        OsRng.fill_bytes(&mut nonce);
        let aad = kek_aad(&self.active_id, release)?;
        let ciphertext = cipher
            .encrypt(
                XNonce::from_slice(&nonce),
                Payload {
                    msg: data_key.as_bytes(),
                    aad: &aad,
                },
            )
            .map_err(|_| PrivateSkillError::Crypto("DEK wrapping failed"))?;
        Ok(WrappedSkillDataKey {
            kek_id: self.active_id.clone(),
            nonce,
            ciphertext,
        })
    }

    pub fn unwrap(
        &self,
        release: &ReleaseIdentity,
        wrapped: &WrappedSkillDataKey,
    ) -> Result<SkillDataKey, PrivateSkillError> {
        let key = self
            .keys
            .get(&wrapped.kek_id)
            .ok_or(PrivateSkillError::Crypto("wrapping KEK is unavailable"))?;
        let cipher = XChaCha20Poly1305::new_from_slice(key.as_ref())
            .map_err(|_| PrivateSkillError::Crypto("invalid KEK"))?;
        let aad = kek_aad(&wrapped.kek_id, release)?;
        let plaintext = Zeroizing::new(
            cipher
                .decrypt(
                    XNonce::from_slice(&wrapped.nonce),
                    Payload {
                        msg: &wrapped.ciphertext,
                        aad: &aad,
                    },
                )
                .map_err(|_| PrivateSkillError::Crypto("wrapped DEK authentication failed"))?,
        );
        let bytes: [u8; 32] = plaintext
            .as_slice()
            .try_into()
            .map_err(|_| PrivateSkillError::Crypto("invalid wrapped DEK length"))?;
        Ok(SkillDataKey::from_bytes(bytes))
    }
}

impl fmt::Debug for KekRing {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("KekRing")
            .field("active_id", &self.active_id)
            .field("key_ids", &self.keys.keys().collect::<Vec<_>>())
            .finish()
    }
}

fn decode_kek(encoded_key: &SecretString) -> Result<[u8; 32], PrivateSkillError> {
    let decoded = Zeroizing::new(
        URL_SAFE_NO_PAD
            .decode(encoded_key.expose_secret())
            .map_err(|_| PrivateSkillError::Crypto("invalid KEK encoding"))?,
    );
    decoded
        .as_slice()
        .try_into()
        .map_err(|_| PrivateSkillError::Crypto("KEK must contain 32 bytes"))
}

fn kek_aad(key_id: &str, release: &ReleaseIdentity) -> Result<Vec<u8>, PrivateSkillError> {
    #[derive(Serialize)]
    struct Binding<'a> {
        domain: &'static str,
        key_id: &'a str,
        release: &'a ReleaseIdentity,
    }

    serde_json::to_vec(&Binding {
        domain: "catalyst-private-skill-kek-v1",
        key_id,
        release,
    })
    .map_err(|_| PrivateSkillError::Crypto("failed to encode KEK binding"))
}

impl fmt::Debug for SkillDataKey {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("SkillDataKey([REDACTED])")
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct EncryptedPayload {
    pub algorithm: String,
    pub nonce: [u8; 24],
    pub ciphertext: Vec<u8>,
}

#[derive(Debug)]
pub struct EncryptedSkill {
    pub key: SkillDataKey,
    pub payload: EncryptedPayload,
}

pub fn encrypt_skill(
    payload: &[u8],
    aad: &[u8],
    rng: &mut impl CryptoRngCore,
) -> Result<EncryptedSkill, PrivateSkillError> {
    let mut key_bytes = [0_u8; 32];
    rng.fill_bytes(&mut key_bytes);
    let key = SkillDataKey::from_bytes(key_bytes);
    let mut nonce = [0_u8; 24];
    rng.fill_bytes(&mut nonce);
    let cipher = XChaCha20Poly1305::new_from_slice(key.as_bytes())
        .map_err(|_| PrivateSkillError::Crypto("invalid data key"))?;
    let ciphertext = cipher
        .encrypt(XNonce::from_slice(&nonce), Payload { msg: payload, aad })
        .map_err(|_| PrivateSkillError::Crypto("payload encryption failed"))?;

    Ok(EncryptedSkill {
        key,
        payload: EncryptedPayload {
            algorithm: PAYLOAD_ALGORITHM.to_string(),
            nonce,
            ciphertext,
        },
    })
}

pub fn decrypt_skill(
    payload: &EncryptedPayload,
    key: &SkillDataKey,
    aad: &[u8],
) -> Result<Zeroizing<Vec<u8>>, PrivateSkillError> {
    if payload.algorithm != PAYLOAD_ALGORITHM {
        return Err(PrivateSkillError::Crypto(
            "unsupported payload encryption algorithm",
        ));
    }
    let cipher = XChaCha20Poly1305::new_from_slice(key.as_bytes())
        .map_err(|_| PrivateSkillError::Crypto("invalid data key"))?;
    let plaintext = cipher
        .decrypt(
            XNonce::from_slice(&payload.nonce),
            Payload {
                msg: &payload.ciphertext,
                aad,
            },
        )
        .map_err(|_| PrivateSkillError::Crypto("payload authentication failed"))?;
    Ok(Zeroizing::new(plaintext))
}

#[cfg(test)]
mod tests {
    use rand_chacha::ChaCha20Rng;
    use rand_chacha::rand_core::SeedableRng;

    use super::encrypt_skill;

    #[test]
    fn generated_data_keys_are_independent() {
        let mut rng = ChaCha20Rng::from_seed([23; 32]);
        let first = encrypt_skill(b"first", b"first", &mut rng).unwrap();
        let second = encrypt_skill(b"second", b"second", &mut rng).unwrap();

        assert_ne!(first.key.expose_for_test(), second.key.expose_for_test());
    }
}

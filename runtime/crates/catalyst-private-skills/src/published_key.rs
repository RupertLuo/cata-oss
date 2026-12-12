use std::fmt;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::Deserialize;
use serde::Serialize;
use zeroize::Zeroizing;

use crate::PrivateSkillError;
use crate::ReleaseIdentity;
use crate::SkillDataKey;

/// The key material for one private Skill release, in the shape published to the
/// authorization service.
///
/// This carries the data key in the clear. That is deliberate — the transport is
/// an already-authenticated operator channel — but it makes the file holding
/// these secret material: it must never become a release asset, be committed, or
/// outlive the publish step. Contrast the bundle itself, which is public.
#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct PublishedSkillKey {
    pub identity: ReleaseIdentity,
    pub required_capability: String,
    /// base64url (unpadded) encoding of the 32-byte data key.
    data_key: String,
}

impl PublishedSkillKey {
    pub fn new(
        identity: ReleaseIdentity,
        required_capability: impl Into<String>,
        data_key: &SkillDataKey,
    ) -> Result<Self, PrivateSkillError> {
        let required_capability = required_capability.into();
        if required_capability.trim().is_empty() {
            return Err(PrivateSkillError::ReleaseKey(
                "required capability must not be empty",
            ));
        }
        Ok(Self {
            identity,
            required_capability,
            data_key: URL_SAFE_NO_PAD.encode(data_key.as_bytes()),
        })
    }

    /// The wire form, for callers that only forward the key onward.
    pub fn encoded_data_key(&self) -> &str {
        &self.data_key
    }

    pub fn data_key(&self) -> Result<SkillDataKey, PrivateSkillError> {
        decode_data_key(&self.data_key)
    }
}

/// Encode a data key for publication or delivery.
pub fn encode_data_key(data_key: &SkillDataKey) -> String {
    URL_SAFE_NO_PAD.encode(data_key.as_bytes())
}

/// Decode the base64url data key an authorization service returns.
pub fn decode_data_key(encoded: &str) -> Result<SkillDataKey, PrivateSkillError> {
    let decoded = Zeroizing::new(
        URL_SAFE_NO_PAD
            .decode(encoded)
            .map_err(|_| PrivateSkillError::ReleaseKey("invalid data key encoding"))?,
    );
    let bytes: [u8; 32] = decoded
        .as_slice()
        .try_into()
        .map_err(|_| PrivateSkillError::ReleaseKey("data key must contain 32 bytes"))?;
    Ok(SkillDataKey::from_bytes(bytes))
}

impl fmt::Debug for PublishedSkillKey {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("PublishedSkillKey")
            .field("identity", &self.identity)
            .field("required_capability", &self.required_capability)
            .field("data_key", &"[REDACTED]")
            .finish()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_a_data_key_without_exposing_it_in_debug() {
        let identity = ReleaseIdentity::new("alpha", "1.0.0", b"ciphertext");
        let key = SkillDataKey::from_bytes([7_u8; 32]);
        let published = PublishedSkillKey::new(identity, "skill.alpha", &key).unwrap();

        assert_eq!(
            published.data_key().unwrap().fingerprint(),
            key.fingerprint()
        );
        assert!(!format!("{published:?}").contains(published.encoded_data_key()));
    }

    #[test]
    fn rejects_key_material_that_is_not_a_32_byte_key() {
        assert!(decode_data_key("not-base64!!").is_err());
        assert!(decode_data_key(&URL_SAFE_NO_PAD.encode([1_u8; 31])).is_err());
    }

    #[test]
    fn rejects_a_publication_without_a_capability() {
        let identity = ReleaseIdentity::new("alpha", "1.0.0", b"ciphertext");
        let key = SkillDataKey::from_bytes([7_u8; 32]);

        assert!(PublishedSkillKey::new(identity, "  ", &key).is_err());
    }
}

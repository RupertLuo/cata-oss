use crate::MAX_REASONING_ENVELOPE_BYTES;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use catalyst_provider_core::error::ADAPTER_PROTOCOL_INVALID;
use catalyst_provider_core::error::ADAPTER_REQUEST_INVALID;
use catalyst_provider_core::error::CatalystError;
use catalyst_provider_core::error::CatalystResult;
use chacha20poly1305::ChaCha20Poly1305;
use chacha20poly1305::KeyInit;
use chacha20poly1305::Nonce;
use chacha20poly1305::aead::Aead;
use chacha20poly1305::aead::Payload;
use serde::Deserialize;
use serde::Serialize;
use sha2::Digest;
use sha2::Sha256;
use std::fmt;
use zeroize::Zeroize;

const ALGORITHM: &str = "chacha20poly1305";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ReasoningEnvelopePolicy {
    pub version: u8,
    pub provider: &'static str,
    pub key_domain: &'static [u8],
    pub aad: &'static [u8],
    pub credential_label: &'static str,
}

#[derive(Clone, PartialEq, Eq)]
pub struct ReasoningEnvelopeCodec {
    policy: ReasoningEnvelopePolicy,
    key: [u8; 32],
}

impl ReasoningEnvelopeCodec {
    pub fn from_api_key(policy: ReasoningEnvelopePolicy, api_key: &str) -> Self {
        let mut digest = Sha256::new();
        digest.update(policy.key_domain);
        digest.update(api_key.as_bytes());
        Self {
            policy,
            key: digest.finalize().into(),
        }
    }

    pub fn seal(&self, thinking: &str, signature: Option<&str>) -> CatalystResult<String> {
        let mut plaintext = serde_json::to_vec(&ReasoningPayloadRef {
            thinking,
            signature,
        })
        .map_err(|_| seal_error())?;
        let mut nonce = [0u8; 12];
        getrandom::fill(&mut nonce).map_err(|_| seal_error())?;
        let cipher = ChaCha20Poly1305::new((&self.key).into());
        let encrypted = cipher.encrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: &plaintext,
                aad: self.policy.aad,
            },
        );
        plaintext.zeroize();
        let ciphertext = encrypted.map_err(|_| seal_error())?;
        serde_json::to_string(&EncryptedEnvelope {
            version: self.policy.version,
            provider: self.policy.provider.to_string(),
            algorithm: ALGORITHM.to_string(),
            nonce: URL_SAFE_NO_PAD.encode(nonce),
            ciphertext: URL_SAFE_NO_PAD.encode(ciphertext),
        })
        .map_err(|_| seal_error())
    }

    pub fn open(&self, value: &str) -> CatalystResult<ReasoningPayload> {
        if value.len() > MAX_REASONING_ENVELOPE_BYTES {
            return Err(self.open_error());
        }
        let envelope: EncryptedEnvelope =
            serde_json::from_str(value).map_err(|_| self.open_error())?;
        if envelope.version != self.policy.version
            || envelope.provider != self.policy.provider
            || envelope.algorithm != ALGORITHM
        {
            return Err(self.open_error());
        }
        let nonce = URL_SAFE_NO_PAD
            .decode(envelope.nonce)
            .map_err(|_| self.open_error())?;
        let nonce: [u8; 12] = nonce.try_into().map_err(|_| self.open_error())?;
        let ciphertext = URL_SAFE_NO_PAD
            .decode(envelope.ciphertext)
            .map_err(|_| self.open_error())?;
        let cipher = ChaCha20Poly1305::new((&self.key).into());
        let mut plaintext = cipher
            .decrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: &ciphertext,
                    aad: self.policy.aad,
                },
            )
            .map_err(|_| self.open_error())?;
        let payload = serde_json::from_slice(&plaintext).map_err(|_| self.open_error());
        plaintext.zeroize();
        payload
    }

    /// Whether this codec can open `value`, i.e. whether it is one of *our* envelopes for *this*
    /// provider.
    ///
    /// Deliberately total: everything else is simply "not mine". Two different things land in that
    /// bucket and neither is an error — a sibling adapter provider's envelope (the user switched
    /// models mid-thread), and the opaque `encrypted_content` a Responses-native route forwards
    /// straight from its upstream, which is not an envelope at all. Reporting those as failures is
    /// what used to make a Qwen- or GPT-authored history unusable the moment the thread moved to an
    /// adapter provider.
    pub fn can_open(&self, value: &str) -> bool {
        if value.len() > MAX_REASONING_ENVELOPE_BYTES {
            return false;
        }
        serde_json::from_str::<EncryptedEnvelope>(value).is_ok_and(|envelope| {
            envelope.algorithm == ALGORITHM && envelope.provider == self.policy.provider
        })
    }

    fn open_error(&self) -> CatalystError {
        CatalystError::new(
            ADAPTER_REQUEST_INVALID,
            format!(
                "Reasoning metadata is invalid for the current {} credential.",
                self.policy.credential_label
            ),
            Some("Start a new conversation after changing credentials.".to_string()),
        )
    }
}

impl fmt::Debug for ReasoningEnvelopeCodec {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ReasoningEnvelopeCodec")
            .field("provider", &self.policy.provider)
            .field("key", &"[REDACTED]")
            .finish()
    }
}

impl Drop for ReasoningEnvelopeCodec {
    fn drop(&mut self) {
        self.key.zeroize();
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct EncryptedEnvelope {
    version: u8,
    provider: String,
    algorithm: String,
    nonce: String,
    ciphertext: String,
}

#[derive(Serialize)]
struct ReasoningPayloadRef<'a> {
    thinking: &'a str,
    signature: Option<&'a str>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReasoningPayload {
    pub thinking: String,
    pub signature: Option<String>,
}

impl fmt::Debug for ReasoningPayload {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ReasoningPayload")
            .field("thinking", &"[REDACTED]")
            .field("signature", &self.signature.as_ref().map(|_| "[REDACTED]"))
            .finish()
    }
}

fn seal_error() -> CatalystError {
    CatalystError::new(
        ADAPTER_PROTOCOL_INVALID,
        "Reasoning metadata could not be encrypted.",
        Some("Retry the turn; switch models if the error persists.".to_string()),
    )
}

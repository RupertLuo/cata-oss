use sha2::{Digest, Sha256};

pub(super) const DEFAULT_MAX_QUEUE_BYTES: u64 = 64 * 1024 * 1024;
pub(super) const DEFAULT_RETENTION_SECONDS: i64 = 30 * 24 * 60 * 60;
pub(super) const DEFAULT_MAX_QUARANTINED_EVENTS: u64 = 10_000;

const RETRY_BASE_SECONDS: i64 = 5;
const RETRY_MAX_SECONDS: i64 = 60 * 60;

pub(super) fn retry_delay(attempts: i64) -> i64 {
    let exponent = u32::try_from(attempts.saturating_sub(1).min(20)).unwrap_or(20);
    RETRY_BASE_SECONDS
        .saturating_mul(2_i64.saturating_pow(exponent))
        .min(RETRY_MAX_SECONDS)
}

pub(super) fn stable_rejection_code(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
}

pub(crate) fn session_binding(installation_id: &str, user_id: &str, device_id: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"catalyst-usage-session-v1\0");
    hasher.update(installation_id.as_bytes());
    hasher.update(b"\0");
    hasher.update(user_id.as_bytes());
    hasher.update(b"\0");
    hasher.update(device_id.as_bytes());
    format!("{:x}", hasher.finalize())
}

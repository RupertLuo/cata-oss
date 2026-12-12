//! Host metadata and secure request identity for account RPC requests.
#[cfg(test)]
use catalyst_auth_client::ClientError;
#[cfg(test)]
use catalyst_auth_protocol::AuthErrorCode;
#[cfg(test)]
use std::fmt::Write;

#[cfg(debug_assertions)]
pub(crate) fn e2e_bypass_enabled() -> bool {
    std::env::var("CATALYST_E2E_ACCOUNT_BYPASS").as_deref() == Ok("1")
}

#[cfg(not(debug_assertions))]
pub(crate) fn e2e_bypass_enabled() -> bool {
    false
}

#[cfg(test)]
pub(crate) fn registration_attempt_id() -> Result<String, ClientError> {
    let mut bytes = [0_u8; 16];
    getrandom::fill(&mut bytes).map_err(|_| {
        ClientError::new(
            AuthErrorCode::AuthServerUnavailable,
            "Secure random generation is unavailable.",
        )
    })?;
    let mut encoded = String::with_capacity(32);
    for byte in bytes {
        write!(&mut encoded, "{byte:02x}").expect("writing to a String cannot fail");
    }
    Ok(encoded)
}

#[cfg(test)]
mod tests {
    use super::registration_attempt_id;

    #[test]
    fn registration_attempt_ids_are_random_and_fixed_width() {
        let first = registration_attempt_id().unwrap();
        let second = registration_attempt_id().unwrap();

        assert_eq!(first.len(), 32);
        assert!(first.chars().all(|value| value.is_ascii_hexdigit()));
        assert_ne!(first, second);
    }
}

use catalyst_auth_client::ProductSessionStore;
use sha2::{Digest, Sha256};

use super::BackgroundUsageError;

#[derive(Clone, Debug)]
pub(super) struct AccountBindingGateway {
    sessions: ProductSessionStore,
    installation_id: String,
}

impl AccountBindingGateway {
    pub(super) fn new(sessions: ProductSessionStore, installation_id: String) -> Self {
        Self {
            sessions,
            installation_id,
        }
    }

    pub(super) fn current(&self) -> Result<Option<String>, BackgroundUsageError> {
        let Some(session) = self.sessions.load()? else {
            return Ok(None);
        };
        let (user_id, scope) = match session.better_auth_session() {
            Some(native) => (native.catalyst_user_id.as_str(), "account"),
            None => (session.user_id(), session.device_id()),
        };
        let mut digest = Sha256::new();
        digest.update(b"catalyst-background-usage-session-v1\0");
        digest.update(self.installation_id.as_bytes());
        digest.update(b"\0");
        digest.update(user_id.as_bytes());
        digest.update(b"\0");
        digest.update(scope.as_bytes());
        Ok(Some(format!("{:x}", digest.finalize())))
    }
}

#[cfg(test)]
mod tests {
    use catalyst_auth_client::{NativeSessionV2, ProductSession, ProductSessionStore};
    use catalyst_auth_protocol::AuthAuthority;
    use chrono::TimeZone;
    use secrecy::SecretString;

    use super::AccountBindingGateway;

    #[test]
    fn better_auth_session_has_stable_account_usage_binding() {
        let directory = tempfile::tempdir().unwrap();
        let store = ProductSessionStore::new_test_file(directory.path().join("session.json"));
        store
            .save(
                &ProductSession::from_native_session_v2(NativeSessionV2 {
                    authority: AuthAuthority::BetterAuth,
                    session_token: SecretString::from("session"),
                    access_token: SecretString::from("access"),
                    access_token_expires_at: chrono::Utc.timestamp_opt(1_800_000_000, 0).unwrap(),
                    catalyst_user_id: "user".to_string(),
                })
                .unwrap(),
            )
            .unwrap();

        let source = AccountBindingGateway::new(store.clone(), "install".to_string());
        let first = source.current().unwrap().unwrap();
        assert_eq!(Some(first.clone()), source.current().unwrap());

        store
            .save(
                &ProductSession::from_native_session_v2(NativeSessionV2 {
                    authority: AuthAuthority::BetterAuth,
                    session_token: SecretString::from("session-2"),
                    access_token: SecretString::from("access-2"),
                    access_token_expires_at: chrono::Utc.timestamp_opt(1_800_000_000, 0).unwrap(),
                    catalyst_user_id: "user-2".to_string(),
                })
                .unwrap(),
            )
            .unwrap();

        assert_ne!(first, source.current().unwrap().unwrap());
    }

    #[test]
    fn legacy_session_binding_is_stable() {
        let directory = tempfile::tempdir().unwrap();
        let store = ProductSessionStore::new_test_file(directory.path().join("session.json"));
        store
            .save(
                &ProductSession::new(
                    SecretString::from("session"),
                    "device",
                    SecretString::from("private"),
                    "public",
                    "user",
                )
                .unwrap(),
            )
            .unwrap();
        let source = AccountBindingGateway::new(store, "install".to_string());
        assert_eq!(source.current().unwrap(), source.current().unwrap());
        assert!(source.current().unwrap().is_some());
    }
}

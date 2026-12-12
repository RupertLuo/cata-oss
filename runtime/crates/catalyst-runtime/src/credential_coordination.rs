//! Managed credential synchronization policy and version compatibility.
//!
//! This service owns freshness, v6/v5 fallback and authoritative cache replacement.
//! Credential storage remains in catalyst-credentials; Runtime only wires this service.

use crate::error::CatalystResult;
use crate::managed_credentials::ManagedCredentialCache;
use catalyst_auth_client::CatalystAuthClient;
use secrecy::SecretString;
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

const MANAGED_CREDENTIAL_SET_VERSION: u32 = 6;
const LEGACY_MANAGED_CREDENTIAL_SET_VERSION: u32 = 5;
const MANAGED_PROVIDER_IDS: [&str; 8] = [
    "deepseek",
    "siliconflow",
    "tavily",
    "tushare",
    "volcengine",
    "kimi",
    "qwen",
    "openai",
];
const LEGACY_MANAGED_PROVIDER_IDS: [&str; 7] = [
    "deepseek",
    "siliconflow",
    "tavily",
    "tushare",
    "volcengine",
    "kimi",
    "qwen",
];

/// Whether the managed credential cache holds exactly the managed provider
/// set, i.e. the post-sign-in sync has landed and turns can run.
pub fn managed_credentials_are_fresh(managed_credentials: &ManagedCredentialCache) -> bool {
    managed_credentials
        .fresh_exact_set_size(&[&MANAGED_PROVIDER_IDS, &LEGACY_MANAGED_PROVIDER_IDS])
        .ok()
        .flatten()
        .is_some()
}

// ─── ManagedCredentialCoordinator ────────────────────────────────────────────

const MANAGED_CONFIG_DISABLE_ENV: &str = "CODEX_APP_SERVER_DISABLE_MANAGED_CONFIG";

fn managed_config_enabled(required: bool, disable_override: Option<&str>) -> bool {
    required && disable_override != Some("1")
}

/// Single-owner coordinator for managed provider credentials.
///
/// Unifies the `enabled` policy decision (previously duplicated in `lib.rs` and
/// `main.rs`), the freshness check, and all sync paths behind one struct.
#[derive(Debug, Clone)]
pub struct ManagedCredentialCoordinator {
    /// `None` only in the permanently-disabled test constructor.
    auth_client: Option<Arc<CatalystAuthClient>>,
    cache: Arc<ManagedCredentialCache>,
    enabled: bool,
}

impl ManagedCredentialCoordinator {
    /// Constructs the coordinator.  `required` is `ProductRuntime.managed_credentials_required`;
    /// the env-var override is evaluated once here, never duplicated elsewhere.
    pub fn new(
        auth_client: Arc<CatalystAuthClient>,
        cache: Arc<ManagedCredentialCache>,
        required: bool,
    ) -> Self {
        let enabled = managed_config_enabled(
            required,
            std::env::var(MANAGED_CONFIG_DISABLE_ENV).ok().as_deref(),
        );
        Self {
            auth_client: Some(auth_client),
            cache,
            enabled,
        }
    }

    /// Constructs a permanently disabled coordinator (for tests that never sync).
    pub fn disabled() -> Self {
        Self {
            auth_client: None,
            cache: Arc::new(ManagedCredentialCache::default()),
            enabled: false,
        }
    }

    /// Whether managed credentials are operationally enabled.
    pub fn is_enabled(&self) -> bool {
        self.enabled
    }

    /// Direct access to the underlying cache (needed by extensions that resolve
    /// credentials at tool-call time).
    pub fn cache(&self) -> &Arc<ManagedCredentialCache> {
        &self.cache
    }

    /// Returns `true` when the cache holds a fresh, complete set.
    pub fn is_fresh(&self) -> bool {
        managed_credentials_are_fresh(&self.cache)
    }

    /// Ensures credentials are fresh: no-op if disabled or already fresh;
    /// syncs from the auth server otherwise.
    pub async fn ensure(&self) -> CatalystResult<()> {
        if !self.enabled {
            return Ok(());
        }
        let client = self
            .auth_client
            .as_ref()
            .expect("enabled requires auth_client");
        ensure_managed_credentials(client, &self.cache).await?;
        Ok(())
    }

    /// Unconditional sync regardless of freshness (used at startup and post-login).
    /// No-op if disabled.
    pub async fn sync(&self) -> CatalystResult<usize> {
        if !self.enabled {
            return Ok(0);
        }
        let client = self
            .auth_client
            .as_ref()
            .expect("enabled requires auth_client");
        sync_managed_credentials(client, &self.cache).await
    }
}

pub async fn sync_managed_credentials(
    auth_client: &CatalystAuthClient,
    managed_credentials: &ManagedCredentialCache,
) -> CatalystResult<usize> {
    let (response, legacy_response) = match auth_client
        .managed_credentials_for_set(MANAGED_CREDENTIAL_SET_VERSION)
        .await
    {
        Ok(response) => (response, false),
        Err(versioned_error) => {
            match auth_client
                .managed_credentials_for_set(LEGACY_MANAGED_CREDENTIAL_SET_VERSION)
                .await
            {
                Ok(response) => (response, true),
                Err(_) => {
                    if let Some(count) = managed_credentials
                        .fresh_exact_set_size(&[
                            &MANAGED_PROVIDER_IDS,
                            &LEGACY_MANAGED_PROVIDER_IDS,
                        ])
                        .unwrap_or(None)
                    {
                        return Ok(count);
                    }
                    if let Err(error) = managed_credentials.clear_authoritatively().await {
                        tracing::debug!(error = ?error, "managed credential cache clear failed during auth error recovery");
                    }
                    return Err(crate::error::CatalystError::new(
                        crate::error::AUTH_SERVER_UNAVAILABLE,
                        versioned_error.message(),
                        Some(
                            "Sign in again or retry when the authorization service is available."
                                .into(),
                        ),
                    ));
                }
            }
        }
    };
    let (credential_set_id, ttl_seconds) = match (response.credential_set_id, response.ttl_seconds)
    {
        (Some(id), Some(ttl)) if (30..=3_600).contains(&ttl) => (id, ttl),
        _ => {
            managed_credentials
                .clear_authoritatively()
                .await
                .map_err(|_| managed_state_error())?;
            return Err(managed_payload_error());
        }
    };
    let expected: &[&str] = if legacy_response {
        &LEGACY_MANAGED_PROVIDER_IDS
    } else {
        &MANAGED_PROVIDER_IDS
    };
    let mut values = BTreeMap::new();
    for entry in response.credentials {
        if !expected.contains(&entry.provider_id.as_str())
            || entry.value.trim().is_empty()
            || values.contains_key(&entry.provider_id)
        {
            managed_credentials
                .clear_authoritatively()
                .await
                .map_err(|_| managed_state_error())?;
            return Err(managed_payload_error());
        }
        values.insert(entry.provider_id, SecretString::from(entry.value));
    }
    if values.len() != expected.len() || expected.iter().any(|id| !values.contains_key(*id)) {
        managed_credentials
            .clear_authoritatively()
            .await
            .map_err(|_| managed_state_error())?;
        return Err(managed_payload_error());
    }
    let count = values.len();
    managed_credentials
        .replace_authoritatively_versioned(
            values,
            credential_set_id,
            Duration::from_secs(u64::from(ttl_seconds)),
        )
        .await
        .map_err(|_| managed_state_error())?;
    Ok(count)
}

pub async fn ensure_managed_credentials(
    auth_client: &CatalystAuthClient,
    managed_credentials: &ManagedCredentialCache,
) -> CatalystResult<usize> {
    if managed_credentials
        .fresh_exact_set_size(&[&MANAGED_PROVIDER_IDS, &LEGACY_MANAGED_PROVIDER_IDS])
        .map_err(|_| managed_state_error())?
        .is_some()
    {
        return Ok(managed_credentials
            .fresh_exact_set_size(&[&MANAGED_PROVIDER_IDS, &LEGACY_MANAGED_PROVIDER_IDS])
            .map_err(|_| managed_state_error())?
            .expect("fresh set checked above"));
    }
    sync_managed_credentials(auth_client, managed_credentials).await
}

fn managed_payload_error() -> crate::error::CatalystError {
    crate::error::CatalystError::new(
        crate::error::AUTH_SERVER_UNAVAILABLE,
        "Managed provider credentials are incomplete.",
        Some("Retry synchronization or contact the Catalyst administrator.".into()),
    )
}

fn managed_state_error() -> crate::error::CatalystError {
    crate::error::CatalystError::new(
        crate::error::CREDENTIAL_STORE_UNAVAILABLE,
        "Managed credential state is unavailable.",
        Some("Restart Catalyst and retry.".into()),
    )
}

#[cfg(test)]
mod tests {
    use catalyst_auth_client::ProductSession;
    use serde_json::json;
    use wiremock::Mock;
    use wiremock::MockServer;
    use wiremock::ResponseTemplate;
    use wiremock::matchers::body_json;
    use wiremock::matchers::method;
    use wiremock::matchers::path;

    use super::*;
    use catalyst_auth_client::ProductSessionStore;
    use codex_keyring_store::tests::MockKeyringStore;

    #[tokio::test]
    async fn managed_credentials_request_v5_and_replace_the_exact_seven_provider_set() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/v1/provider-credentials"))
            .and(body_json(json!({
                "device_id": "stored-device",
                "credential_set_version": 5
            })))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "ok": true,
                "credential_set_id": 12,
                "ttl_seconds": 300,
                "credentials": [
                    {"provider_id": "deepseek", "value": "deepseek-secret-marker"},
                    {"provider_id": "siliconflow", "value": "siliconflow-secret-marker"},
                    {"provider_id": "tavily", "value": "tavily-secret-marker"},
                    {"provider_id": "tushare", "value": "tushare-secret-marker"},
                    {"provider_id": "volcengine", "value": "volcengine-secret-marker"},
                    {"provider_id": "kimi", "value": "kimi-secret-marker"},
                    {"provider_id": "qwen", "value": "qwen-secret-marker"}
                ]
            })))
            .expect(1)
            .mount(&server)
            .await;
        let cache = ManagedCredentialCache::default();

        assert_eq!(
            sync_managed_credentials(&managed_client(&server), &cache)
                .await
                .unwrap(),
            7
        );
        assert!(
            cache
                .contains_exactly(&[
                    "deepseek",
                    "siliconflow",
                    "tavily",
                    "tushare",
                    "volcengine",
                    "kimi",
                    "qwen"
                ])
                .unwrap()
        );
    }

    #[tokio::test]
    async fn v6_rejection_falls_back_to_v5_and_preserves_its_fresh_cache() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/v1/provider-credentials"))
            .and(body_json(json!({
                "device_id": "stored-device",
                "credential_set_version": 5
            })))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "ok": true,
                "credential_set_id": 7,
                "ttl_seconds": 300,
                "credentials": [
                    {"provider_id": "deepseek", "value": "deepseek-secret-marker"},
                    {"provider_id": "siliconflow", "value": "siliconflow-secret-marker"},
                    {"provider_id": "tavily", "value": "tavily-secret-marker"},
                    {"provider_id": "tushare", "value": "tushare-secret-marker"},
                    {"provider_id": "volcengine", "value": "volcengine-secret-marker"},
                    {"provider_id": "kimi", "value": "kimi-secret-marker"},
                    {"provider_id": "qwen", "value": "qwen-secret-marker"}
                ]
            })))
            .expect(1)
            .mount(&server)
            .await;
        let cache = ManagedCredentialCache::default();
        assert_eq!(
            sync_managed_credentials(&managed_client(&server), &cache)
                .await
                .unwrap(),
            7
        );
        server.reset().await;

        assert_eq!(
            sync_managed_credentials(&managed_client(&server), &cache)
                .await
                .unwrap(),
            7
        );
        assert!(
            cache
                .is_fresh_exactly(&LEGACY_MANAGED_PROVIDER_IDS)
                .unwrap()
        );
    }

    #[tokio::test]
    async fn missing_qwen_in_v5_clears_stale_cache_and_returns_a_sanitized_error() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/v1/provider-credentials"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "ok": true,
                "credential_set_id": 8,
                "ttl_seconds": 300,
                "credentials": [
                    {"provider_id": "deepseek", "value": "deepseek-secret-marker"},
                    {"provider_id": "siliconflow", "value": "siliconflow-secret-marker"},
                    {"provider_id": "tavily", "value": "tavily-secret-marker"},
                    {"provider_id": "tushare", "value": "tushare-secret-marker"},
                    {"provider_id": "volcengine", "value": "volcengine-secret-marker"},
                    {"provider_id": "kimi", "value": "kimi-secret-marker"}
                ]
            })))
            .mount(&server)
            .await;
        let cache = ManagedCredentialCache::default();
        cache
            .replace(BTreeMap::from([(
                "stale".to_string(),
                SecretString::from("stale-secret-marker"),
            )]))
            .unwrap();

        let error = sync_managed_credentials(&managed_client(&server), &cache)
            .await
            .unwrap_err();

        assert_eq!(error.code(), crate::error::AUTH_SERVER_UNAVAILABLE);
        assert!(cache.contains_exactly(&[]).unwrap());
        let debug = format!("{error:?}");
        for marker in [
            "deepseek-secret-marker",
            "siliconflow-secret-marker",
            "tavily-secret-marker",
            "tushare-secret-marker",
            "volcengine-secret-marker",
            "kimi-secret-marker",
            "qwen-secret-marker",
            "stale-secret-marker",
        ] {
            assert!(!debug.contains(marker));
        }
    }

    #[tokio::test]
    async fn v6_sync_replaces_stale_entries_and_ensure_reuses_fresh_set_without_network() {
        let server = MockServer::start().await;
        let credentials = MANAGED_PROVIDER_IDS
            .iter()
            .map(|id| json!({"provider_id": id, "value": format!("fixture-{id}")}))
            .collect::<Vec<_>>();
        Mock::given(method("POST"))
            .and(path("/v1/provider-credentials"))
            .and(body_json(json!({
                "device_id": "stored-device",
                "credential_set_version": 6
            })))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "ok": true,
                "credential_set_id": 23,
                "ttl_seconds": 300,
                "credentials": credentials
            })))
            .expect(1)
            .mount(&server)
            .await;
        let cache = ManagedCredentialCache::default();
        cache
            .replace(BTreeMap::from([(
                "obsolete".to_owned(),
                SecretString::from("fixture-obsolete"),
            )]))
            .unwrap();
        let client = managed_client(&server);
        assert_eq!(sync_managed_credentials(&client, &cache).await.unwrap(), 8);
        assert!(cache.is_fresh_exactly(&MANAGED_PROVIDER_IDS).unwrap());
        assert_eq!(
            ensure_managed_credentials(&client, &cache).await.unwrap(),
            8
        );
        assert_eq!(server.received_requests().await.unwrap().len(), 1);
    }

    fn managed_client(server: &MockServer) -> CatalystAuthClient {
        let store = ProductSessionStore::new(Arc::new(MockKeyringStore::default()));
        store
            .save(
                &ProductSession::new(
                    SecretString::from("stored-token"),
                    "stored-device",
                    SecretString::from("stored-private-key"),
                    "stored-public-key",
                    "stored-user",
                )
                .unwrap(),
            )
            .unwrap();
        CatalystAuthClient::new(
            url::Url::parse(&format!("{}/", server.uri())).unwrap(),
            reqwest::Client::new(),
            store,
        )
        .unwrap()
    }

    // ─── ManagedCredentialCoordinator policy tests ─────────────────────

    #[test]
    fn coordinator_disabled_returns_not_enabled() {
        let coord = ManagedCredentialCoordinator::disabled();
        assert!(!coord.is_enabled());
    }

    #[test]
    fn coordinator_enablement_requires_product_policy_and_honors_exact_override() {
        for override_value in [None, Some("0"), Some("true"), Some("1")] {
            assert!(!managed_config_enabled(false, override_value));
            assert_eq!(
                managed_config_enabled(true, override_value),
                override_value != Some("1")
            );
        }
    }

    #[tokio::test]
    async fn coordinator_ensure_noop_when_disabled() {
        let coord = ManagedCredentialCoordinator::disabled();
        assert!(coord.ensure().await.is_ok());
    }

    #[tokio::test]
    async fn coordinator_sync_noop_when_disabled() {
        let coord = ManagedCredentialCoordinator::disabled();
        assert_eq!(coord.sync().await.unwrap(), 0);
    }
}

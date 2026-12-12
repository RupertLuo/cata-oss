use catalyst_provider_core::error::CREDENTIAL_STORE_UNAVAILABLE;
use catalyst_provider_core::error::CatalystError;
use catalyst_provider_core::error::CatalystResult;
use catalyst_provider_core::provider_registry::ProviderKind;
use catalyst_provider_core::provider_registry::ProviderSpec;
use chrono::DateTime;
use chrono::Utc;
use codex_keyring_store::KeyringStore;
use codex_utils_sensitive_string::SensitiveString;
use serde::Deserialize;
use serde::Serialize;
use std::collections::BTreeMap;
use std::fmt;
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::RwLock;
use zeroize::Zeroizing;

pub const KEYCHAIN_SERVICE: &str = "Catalyst Codex";
const RECORD_VERSION: u32 = 1;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VerificationState {
    Verified,
    Unverified,
}

pub struct StoredCredential {
    pub api_key: SensitiveString,
    pub verification_state: VerificationState,
    pub last_verified_at: Option<DateTime<Utc>>,
    pub base_url: Option<String>,
}

/// Validates and normalizes an optional custom API base URL (must be HTTP(S) with host,
/// no embedded credentials, no query or fragment; trailing slash stripped).
pub fn normalize_custom_base_url(raw: Option<&str>) -> CatalystResult<Option<String>> {
    let Some(trimmed) = raw.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    if trimmed.len() > 2048 {
        return Err(CatalystError::new(
            catalyst_provider_core::error::CREDENTIAL_VALIDATION_FAILED,
            "Custom API Base URL is too long.",
            Some("Enter a valid HTTP(S) API Base URL and try again.".to_string()),
        ));
    }
    let parsed = url::Url::parse(trimmed).map_err(|_| {
        CatalystError::new(
            catalyst_provider_core::error::CREDENTIAL_VALIDATION_FAILED,
            "Custom API Base URL is not a valid URL.",
            Some("Enter an HTTP(S) URL such as https://api.deepseek.com.".to_string()),
        )
    })?;
    if !matches!(parsed.scheme(), "http" | "https")
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err(CatalystError::new(
            catalyst_provider_core::error::CREDENTIAL_VALIDATION_FAILED,
            "Custom API Base URL must be an HTTP(S) URL without credentials, query, or fragment.",
            Some("Enter an HTTP(S) base URL such as https://api.deepseek.com or https://your-gateway.example.com/v1.".to_string()),
        ));
    }
    Ok(Some(trimmed.trim_end_matches('/').to_string()))
}

pub trait CredentialRecordStore: fmt::Debug + Send + Sync {
    fn load(&self, provider: &ProviderSpec) -> CatalystResult<Option<StoredCredential>>;
    fn save(&self, provider: &ProviderSpec, credential: &StoredCredential) -> CatalystResult<()>;
    fn delete(&self, provider: &ProviderSpec) -> CatalystResult<bool>;
}

#[derive(Default)]
pub struct EphemeralCredentialStore {
    records: RwLock<BTreeMap<String, StoredCredentialRecord>>,
}

impl fmt::Debug for EphemeralCredentialStore {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let accounts = self
            .records
            .read()
            .map(|records| records.keys().cloned().collect::<Vec<_>>())
            .unwrap_or_default();
        formatter
            .debug_struct("EphemeralCredentialStore")
            .field("accounts", &accounts)
            .finish()
    }
}

impl CredentialRecordStore for EphemeralCredentialStore {
    fn load(&self, provider: &ProviderSpec) -> CatalystResult<Option<StoredCredential>> {
        let records = self
            .records
            .read()
            .map_err(|_| store_unavailable(provider))?;
        Ok(records
            .get(&account(provider))
            .cloned()
            .map(|record| StoredCredential {
                api_key: SensitiveString::new(record.api_key),
                verification_state: record.verification_state,
                last_verified_at: record.last_verified_at,
                base_url: record.base_url,
            }))
    }

    fn save(&self, provider: &ProviderSpec, credential: &StoredCredential) -> CatalystResult<()> {
        self.records
            .write()
            .map_err(|_| store_unavailable(provider))?
            .insert(
                account(provider),
                StoredCredentialRecord {
                    version: RECORD_VERSION,
                    api_key: credential.api_key.expose_secret().to_string(),
                    verification_state: credential.verification_state,
                    last_verified_at: credential.last_verified_at,
                    base_url: credential.base_url.clone(),
                },
            );
        Ok(())
    }

    fn delete(&self, provider: &ProviderSpec) -> CatalystResult<bool> {
        Ok(self
            .records
            .write()
            .map_err(|_| store_unavailable(provider))?
            .remove(&account(provider))
            .is_some())
    }
}

impl fmt::Debug for StoredCredential {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("StoredCredential")
            .field("api_key", &"[REDACTED]")
            .field("verification_state", &self.verification_state)
            .field("last_verified_at", &self.last_verified_at)
            .field("base_url", &self.base_url)
            .finish()
    }
}

#[derive(Clone, Debug)]
pub struct KeychainCredentialStore {
    keyring: Arc<dyn KeyringStore>,
}

impl KeychainCredentialStore {
    pub fn new(keyring: Arc<dyn KeyringStore>) -> Self {
        Self { keyring }
    }

    pub fn load(&self, provider: &ProviderSpec) -> CatalystResult<Option<StoredCredential>> {
        let raw = self
            .keyring
            .load(KEYCHAIN_SERVICE, &account(provider))
            .map_err(|_| store_unavailable(provider))?;
        let Some(raw) = raw else {
            return Ok(None);
        };
        let raw = Zeroizing::new(raw);
        let record: StoredCredentialRecord =
            serde_json::from_str(raw.as_str()).map_err(|_| store_unavailable(provider))?;
        let StoredCredentialRecord {
            version,
            api_key,
            verification_state,
            last_verified_at,
            base_url,
        } = record;
        let api_key = SensitiveString::new(api_key);
        if version != RECORD_VERSION {
            return Err(store_unavailable(provider));
        }
        Ok(Some(StoredCredential {
            api_key,
            verification_state,
            last_verified_at,
            base_url,
        }))
    }

    pub fn save(
        &self,
        provider: &ProviderSpec,
        credential: &StoredCredential,
    ) -> CatalystResult<()> {
        let record = BorrowedCredentialRecord {
            version: RECORD_VERSION,
            api_key: credential.api_key.expose_secret(),
            verification_state: credential.verification_state,
            last_verified_at: credential.last_verified_at,
            base_url: credential.base_url.as_deref(),
        };
        let serialized = Zeroizing::new(
            serde_json::to_string(&record).map_err(|_| store_unavailable(provider))?,
        );
        self.keyring
            .save(KEYCHAIN_SERVICE, &account(provider), serialized.as_str())
            .map_err(|_| store_unavailable(provider))
    }

    pub fn delete(&self, provider: &ProviderSpec) -> CatalystResult<bool> {
        self.keyring
            .delete(KEYCHAIN_SERVICE, &account(provider))
            .map_err(|_| store_unavailable(provider))
    }
}

impl CredentialRecordStore for KeychainCredentialStore {
    fn load(&self, provider: &ProviderSpec) -> CatalystResult<Option<StoredCredential>> {
        KeychainCredentialStore::load(self, provider)
    }

    fn save(&self, provider: &ProviderSpec, credential: &StoredCredential) -> CatalystResult<()> {
        KeychainCredentialStore::save(self, provider, credential)
    }

    fn delete(&self, provider: &ProviderSpec) -> CatalystResult<bool> {
        KeychainCredentialStore::delete(self, provider)
    }
}

#[derive(Serialize)]
struct BorrowedCredentialRecord<'a> {
    version: u32,
    api_key: &'a str,
    verification_state: VerificationState,
    last_verified_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    base_url: Option<&'a str>,
}

#[derive(Clone, Serialize, Deserialize)]
struct StoredCredentialRecord {
    version: u32,
    api_key: String,
    verification_state: VerificationState,
    last_verified_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    base_url: Option<String>,
}

/// Local file-backed credential store for the open-source BYOK edition.
///
/// Persists provider credentials in `$CODEX_HOME/credentials.json` with `0600` permissions on Unix,
/// avoiding OS Keychain prompt hangs and unsigned-binary ACL issues across local rebuilds.
pub struct FileCredentialStore {
    path: PathBuf,
    lock: Mutex<()>,
}

impl fmt::Debug for FileCredentialStore {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("FileCredentialStore")
            .field("path", &self.path)
            .finish()
    }
}

impl FileCredentialStore {
    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            lock: Mutex::new(()),
        }
    }

    fn read_map(&self, provider: &ProviderSpec) -> CatalystResult<BTreeMap<String, StoredCredentialRecord>> {
        match fs::read_to_string(&self.path) {
            Ok(raw) => {
                let raw = Zeroizing::new(raw);
                if raw.trim().is_empty() {
                    return Ok(BTreeMap::new());
                }
                serde_json::from_str(raw.as_str()).map_err(|_| store_unavailable(provider))
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(BTreeMap::new()),
            Err(_) => Err(store_unavailable(provider)),
        }
    }

    fn write_map(
        &self,
        provider: &ProviderSpec,
        map: &BTreeMap<String, StoredCredentialRecord>,
    ) -> CatalystResult<()> {
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent).map_err(|_| store_unavailable(provider))?;
        }
        let serialized = Zeroizing::new(
            serde_json::to_string_pretty(map).map_err(|_| store_unavailable(provider))?,
        );
        let tmp_path = self.path.with_extension("json.tmp");
        fs::write(&tmp_path, serialized.as_bytes()).map_err(|_| store_unavailable(provider))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600));
        }
        fs::rename(&tmp_path, &self.path).map_err(|_| store_unavailable(provider))?;
        Ok(())
    }
}

impl CredentialRecordStore for FileCredentialStore {
    fn load(&self, provider: &ProviderSpec) -> CatalystResult<Option<StoredCredential>> {
        let _guard = self.lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let map = self.read_map(provider)?;
        let Some(record) = map.get(&account(provider)).cloned() else {
            return Ok(None);
        };
        if record.version != RECORD_VERSION {
            return Err(store_unavailable(provider));
        }
        Ok(Some(StoredCredential {
            api_key: SensitiveString::new(record.api_key),
            verification_state: record.verification_state,
            last_verified_at: record.last_verified_at,
            base_url: record.base_url,
        }))
    }

    fn save(&self, provider: &ProviderSpec, credential: &StoredCredential) -> CatalystResult<()> {
        let _guard = self.lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut map = self.read_map(provider)?;
        map.insert(
            account(provider),
            StoredCredentialRecord {
                version: RECORD_VERSION,
                api_key: credential.api_key.expose_secret().to_string(),
                verification_state: credential.verification_state,
                last_verified_at: credential.last_verified_at,
                base_url: credential.base_url.clone(),
            },
        );
        self.write_map(provider, &map)
    }

    fn delete(&self, provider: &ProviderSpec) -> CatalystResult<bool> {
        let _guard = self.lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut map = self.read_map(provider)?;
        let removed = map.remove(&account(provider)).is_some();
        if removed {
            self.write_map(provider, &map)?;
        }
        Ok(removed)
    }
}

fn account(provider: &ProviderSpec) -> String {
    let namespace = match provider.kind {
        ProviderKind::ModelProvider => "provider",
        ProviderKind::SearchService => "service",
    };
    format!("{namespace}:{}", provider.id)
}

fn store_unavailable(provider: &ProviderSpec) -> CatalystError {
    CatalystError::new(
        CREDENTIAL_STORE_UNAVAILABLE,
        format!("Credential storage for {} is unavailable.", provider.id),
        Some(format!("Set {} instead.", provider.credential_env)),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use catalyst_provider_core::error::CREDENTIAL_STORE_UNAVAILABLE;
    use catalyst_provider_core::ids::ProviderId;
    use catalyst_provider_core::provider_registry::CredentialValidationPolicy;
    use catalyst_provider_core::provider_registry::ProviderKind;
    use catalyst_provider_core::provider_registry::ProviderSpec;
    use chrono::TimeZone;
    use codex_keyring_store::KeyringStore;
    use codex_keyring_store::tests::MockKeyringStore;
    use codex_utils_sensitive_string::SensitiveString;
    use std::sync::Arc;

    fn provider(id: &str, kind: ProviderKind) -> ProviderSpec {
        ProviderSpec {
            id: ProviderId::new(id).unwrap(),
            display_name: id.to_string(),
            credential_env: format!("CATALYST_{}_API_KEY", id.to_ascii_uppercase()),
            transport: catalyst_provider_core::provider_registry::ProviderTransport::Adapter {
                adapter_id: catalyst_provider_core::ids::AdapterId::new(format!("{id}-adapter"))
                    .unwrap(),
            },
            kind,
            validation_policy: CredentialValidationPolicy::Eager,
        }
    }

    fn verified_record(secret: &str) -> StoredCredential {
        StoredCredential {
            api_key: SensitiveString::new(secret.to_string()),
            verification_state: VerificationState::Verified,
            last_verified_at: Some(
                chrono::Utc
                    .with_ymd_and_hms(2026, 6, 30, 1, 2, 3)
                    .single()
                    .unwrap(),
            ),
            base_url: None,
        }
    }

    #[test]
    fn provider_accounts_are_isolated_and_delete_is_scoped() {
        let keyring = Arc::new(MockKeyringStore::default());
        let store = KeychainCredentialStore::new(keyring.clone());
        let glm = provider("glm", ProviderKind::ModelProvider);
        let kimi = provider("kimi", ProviderKind::ModelProvider);
        let siliconflow = provider("siliconflow", ProviderKind::ModelProvider);
        store.save(&glm, &verified_record("glm-secret")).unwrap();
        store.save(&kimi, &verified_record("kimi-secret")).unwrap();
        store
            .save(&siliconflow, &verified_record("siliconflow-secret"))
            .unwrap();

        assert!(keyring.saved_value("provider:glm").is_some());
        assert!(keyring.saved_value("provider:kimi").is_some());
        assert!(keyring.saved_value("provider:siliconflow").is_some());
        assert_eq!(
            store.load(&glm).unwrap().unwrap().api_key.expose_secret(),
            "glm-secret"
        );
        assert_eq!(
            store.load(&kimi).unwrap().unwrap().api_key.expose_secret(),
            "kimi-secret"
        );
        assert_eq!(
            store
                .load(&siliconflow)
                .unwrap()
                .unwrap()
                .api_key
                .expose_secret(),
            "siliconflow-secret"
        );

        assert!(store.delete(&glm).unwrap());
        assert!(store.load(&glm).unwrap().is_none());
        assert_eq!(
            store.load(&kimi).unwrap().unwrap().api_key.expose_secret(),
            "kimi-secret"
        );
    }

    #[test]
    fn service_accounts_use_a_distinct_keychain_namespace() {
        let keyring = Arc::new(MockKeyringStore::default());
        let store = KeychainCredentialStore::new(keyring.clone());
        let model_provider = provider("deepseek", ProviderKind::ModelProvider);
        let search_service = provider("tavily", ProviderKind::SearchService);

        store
            .save(&model_provider, &verified_record("model-secret"))
            .unwrap();
        store
            .save(&search_service, &verified_record("search-secret"))
            .unwrap();

        assert!(keyring.saved_value("provider:deepseek").is_some());
        assert!(keyring.saved_value("service:tavily").is_some());
    }

    #[test]
    fn malformed_and_unknown_records_are_redacted() {
        let keyring = Arc::new(MockKeyringStore::default());
        let store = KeychainCredentialStore::new(keyring.clone());
        let account = "provider:glm";
        let glm = provider("glm", ProviderKind::ModelProvider);
        for raw in [
            "not-json-seeded-secret-marker-7f3c",
            r#"{"version":99,"api_key":"seeded-secret-marker-7f3c","verification_state":"verified","last_verified_at":null}"#,
        ] {
            keyring.save(KEYCHAIN_SERVICE, account, raw).unwrap();
            let error = store.load(&glm).unwrap_err();
            assert_eq!(error.code(), CREDENTIAL_STORE_UNAVAILABLE);
            let rendered = format!("{error}\n{error:?}");
            assert!(!rendered.contains("seeded-secret-marker-7f3c"));
        }
    }

    #[test]
    fn file_credential_store_persists_loads_and_deletes_without_keychain() {
        let dir = std::env::temp_dir().join(format!(
            "catalyst-oss-cred-store-test-{}",
            std::process::id()
        ));
        let path = dir.join("credentials.json");
        let _ = fs::remove_dir_all(&dir);
        let store = FileCredentialStore::new(path.clone());
        let deepseek = provider("deepseek", ProviderKind::ModelProvider);

        assert!(store.load(&deepseek).unwrap().is_none());

        let mut record = verified_record("sk-deepseek-oss-test");
        record.base_url = Some("https://proxy.example.com/v1".to_string());
        store.save(&deepseek, &record).unwrap();
        let loaded = store.load(&deepseek).unwrap().expect("saved credential");
        assert_eq!(loaded.api_key.expose_secret(), "sk-deepseek-oss-test");
        assert_eq!(loaded.verification_state, VerificationState::Verified);
        assert_eq!(
            loaded.base_url.as_deref(),
            Some("https://proxy.example.com/v1")
        );

        assert_eq!(
            normalize_custom_base_url(Some(" https://proxy.example.com/v1/ ")).unwrap(),
            Some("https://proxy.example.com/v1".to_string())
        );
        assert_eq!(normalize_custom_base_url(Some("   ")).unwrap(), None);
        assert!(normalize_custom_base_url(Some("ftp://proxy.example.com")).is_err());
        assert!(normalize_custom_base_url(Some("https://user:pass@proxy.example.com")).is_err());
        assert!(normalize_custom_base_url(Some("https://proxy.example.com?key=1")).is_err());

        assert!(store.delete(&deepseek).unwrap());
        assert!(store.load(&deepseek).unwrap().is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn stored_credential_debug_is_redacted() {
        let stored = verified_record("seeded-secret-marker-7f3c");
        assert!(!format!("{stored:?}").contains("seeded-secret-marker-7f3c"));
    }
}

use std::fmt;
use std::fs::OpenOptions;
use std::io::Write;
use std::path::PathBuf;
use std::sync::Arc;

use catalyst_auth_protocol::AuthAuthority;
use chrono::DateTime;
use chrono::Utc;
use codex_keyring_store::KeyringStore;
use secrecy::ExposeSecret;
use secrecy::SecretString;
use serde::Deserialize;
use serde::Serialize;
use zeroize::Zeroizing;

use crate::ClientError;

const KEYCHAIN_SERVICE: &str = "Catalyst";
const KEYCHAIN_ACCOUNT: &str = "product-session";
const RECORD_VERSION: u32 = 2;
const LEGACY_RECORD_VERSION: u32 = 1;

#[derive(Clone)]
pub struct ProductSession {
    authority: AuthAuthority,
    legacy: Option<LegacySession>,
    better_auth: Option<NativeSessionV2>,
}

#[derive(Clone)]
struct LegacySession {
    session_token: SecretString,
    device_id: String,
    device_private_key: SecretString,
    device_public_key: String,
    user_id: String,
}

#[derive(Clone)]
pub struct NativeSessionV2 {
    pub authority: AuthAuthority,
    pub session_token: SecretString,
    pub access_token: SecretString,
    pub access_token_expires_at: DateTime<Utc>,
    pub catalyst_user_id: String,
}

impl fmt::Debug for NativeSessionV2 {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("NativeSessionV2")
            .field("authority", &self.authority)
            .field("session_token", &"[REDACTED]")
            .field("access_token", &"[REDACTED]")
            .field("access_token_expires_at", &self.access_token_expires_at)
            .field("catalyst_user_id", &"[REDACTED]")
            .finish()
    }
}

impl ProductSession {
    pub fn new(
        session_token: SecretString,
        device_id: impl Into<String>,
        device_private_key: SecretString,
        device_public_key: impl Into<String>,
        user_id: impl Into<String>,
    ) -> Result<Self, ClientError> {
        let device_id = device_id.into();
        let device_public_key = device_public_key.into();
        let user_id = user_id.into();
        if session_token.expose_secret().trim().is_empty()
            || device_id.trim().is_empty()
            || device_private_key.expose_secret().trim().is_empty()
            || device_public_key.trim().is_empty()
            || user_id.trim().is_empty()
        {
            return Err(ClientError::invalid_session());
        }
        Ok(Self {
            authority: AuthAuthority::Legacy,
            legacy: Some(LegacySession {
                session_token,
                device_id,
                device_private_key,
                device_public_key,
                user_id,
            }),
            better_auth: None,
        })
    }

    pub fn from_native_session_v2(session: NativeSessionV2) -> Result<Self, ClientError> {
        if session.authority != AuthAuthority::BetterAuth
            || session.session_token.expose_secret().trim().is_empty()
            || session.access_token.expose_secret().trim().is_empty()
            || session.catalyst_user_id.trim().is_empty()
        {
            return Err(ClientError::invalid_session());
        }
        Ok(Self {
            authority: AuthAuthority::BetterAuth,
            legacy: None,
            better_auth: Some(session),
        })
    }

    pub fn authority(&self) -> AuthAuthority {
        self.authority
    }

    pub fn better_auth_session(&self) -> Option<&NativeSessionV2> {
        self.better_auth.as_ref()
    }

    fn legacy(&self) -> &LegacySession {
        self.legacy
            .as_ref()
            .expect("Better Auth session cannot be used as a legacy device session")
    }

    pub fn session_token(&self) -> &SecretString {
        &self.legacy().session_token
    }

    pub fn device_id(&self) -> &str {
        &self.legacy().device_id
    }

    pub fn device_private_key(&self) -> &SecretString {
        &self.legacy().device_private_key
    }

    pub fn device_public_key(&self) -> &str {
        &self.legacy().device_public_key
    }

    pub fn user_id(&self) -> &str {
        &self.legacy().user_id
    }
}

impl fmt::Debug for ProductSession {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ProductSession")
            .field("authority", &self.authority)
            .field("legacy", &self.legacy.as_ref().map(LegacySessionDebug))
            .field("better_auth", &self.better_auth)
            .finish()
    }
}

struct LegacySessionDebug<'a>(&'a LegacySession);

impl fmt::Debug for LegacySessionDebug<'_> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("LegacySession")
            .field("session_token", &"[REDACTED]")
            .field("device_id", &self.0.device_id)
            .field("device_private_key", &"[REDACTED]")
            .field("device_public_key", &self.0.device_public_key)
            .field("user_id", &self.0.user_id)
            .finish()
    }
}

#[derive(Clone)]
pub struct ProductSessionStore {
    backend: ProductSessionBackend,
}

#[derive(Clone)]
enum ProductSessionBackend {
    Keyring(Arc<dyn KeyringStore>),
    File(PathBuf),
}

impl ProductSessionStore {
    pub fn new(keyring: Arc<dyn KeyringStore>) -> Self {
        Self {
            backend: ProductSessionBackend::Keyring(keyring),
        }
    }

    pub fn for_runtime(keyring: Arc<dyn KeyringStore>) -> Self {
        #[cfg(debug_assertions)]
        if let Some(path) = std::env::var_os("CATALYST_E2E_PRODUCT_SESSION_FILE") {
            return Self::new_file(PathBuf::from(path));
        }
        if let Some(path) = std::env::var_os("CATALYST_PRODUCT_SESSION_FILE") {
            return Self::new_file(PathBuf::from(path));
        }
        if let Some(home) = std::env::var_os("CODEX_HOME") {
            return Self::new_file(PathBuf::from(home).join("product-session.json"));
        }
        Self::new(keyring)
    }

    pub fn new_test_file(path: PathBuf) -> Self {
        Self::new_file(path)
    }

    pub fn new_file(path: PathBuf) -> Self {
        Self {
            backend: ProductSessionBackend::File(path),
        }
    }

    pub fn load(&self) -> Result<Option<ProductSession>, ClientError> {
        let raw = match &self.backend {
            ProductSessionBackend::Keyring(keyring) => keyring
                .load(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT)
                .map_err(|_| ClientError::storage())?,
            ProductSessionBackend::File(path) => match std::fs::read_to_string(path) {
                Ok(value) => Some(value),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
                Err(_) => return Err(ClientError::storage()),
            },
        };
        let Some(raw) = raw else {
            return Ok(None);
        };
        let raw = Zeroizing::new(raw);
        load_session_record(&raw).map(Some)
    }

    pub fn save(&self, session: &ProductSession) -> Result<(), ClientError> {
        let serialized = Zeroizing::new(save_session_record(session)?);
        match &self.backend {
            ProductSessionBackend::Keyring(keyring) => keyring
                .save(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, &serialized)
                .map_err(|_| ClientError::storage()),
            ProductSessionBackend::File(path) => save_session_file(path, serialized.as_bytes()),
        }
    }

    pub fn delete(&self) -> Result<bool, ClientError> {
        match &self.backend {
            ProductSessionBackend::Keyring(keyring) => keyring
                .delete(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT)
                .map_err(|_| ClientError::storage()),
            ProductSessionBackend::File(path) => match std::fs::remove_file(path) {
                Ok(()) => Ok(true),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
                Err(_) => Err(ClientError::storage()),
            },
        }
    }
}

fn save_session_file(path: &PathBuf, bytes: &[u8]) -> Result<(), ClientError> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|_| ClientError::storage())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700))
                .map_err(|_| ClientError::storage())?;
        }
    }
    let mut options = OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path).map_err(|_| ClientError::storage())?;
    file.write_all(bytes).map_err(|_| ClientError::storage())?;
    file.sync_all().map_err(|_| ClientError::storage())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(std::fs::Permissions::from_mode(0o600))
            .map_err(|_| ClientError::storage())?;
    }
    Ok(())
}

impl fmt::Debug for ProductSessionStore {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ProductSessionStore")
            .finish_non_exhaustive()
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ProductSessionRecordV1 {
    version: u32,
    session_token: String,
    device_id: String,
    device_private_key: String,
    device_public_key: String,
    user_id: String,
}

#[derive(Serialize, Deserialize)]
struct ProductSessionRecordV2Header {
    version: u32,
    authority: AuthAuthority,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LegacyProductSessionRecordV2 {
    version: u32,
    authority: AuthAuthority,
    session_token: String,
    device_id: String,
    device_private_key: String,
    device_public_key: String,
    user_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BetterAuthSessionRecordV2 {
    version: u32,
    authority: AuthAuthority,
    session_token: String,
    access_token: String,
    access_token_expires_at: DateTime<Utc>,
    catalyst_user_id: String,
}

#[derive(Serialize)]
struct BorrowedLegacyProductSessionRecordV2<'a> {
    version: u32,
    authority: AuthAuthority,
    session_token: &'a str,
    device_id: &'a str,
    device_private_key: &'a str,
    device_public_key: &'a str,
    user_id: &'a str,
}

#[derive(Serialize)]
struct BorrowedBetterAuthSessionRecordV2<'a> {
    version: u32,
    authority: AuthAuthority,
    session_token: &'a str,
    access_token: &'a str,
    access_token_expires_at: DateTime<Utc>,
    catalyst_user_id: &'a str,
}

fn load_session_record(raw: &str) -> Result<ProductSession, ClientError> {
    let version: serde_json::Value =
        serde_json::from_str(raw).map_err(|_| ClientError::storage())?;
    let version = version
        .get("version")
        .and_then(serde_json::Value::as_u64)
        .ok_or_else(ClientError::storage)? as u32;
    match version {
        LEGACY_RECORD_VERSION => {
            let record: ProductSessionRecordV1 =
                serde_json::from_str(raw).map_err(|_| ClientError::storage())?;
            if record.version != LEGACY_RECORD_VERSION {
                return Err(ClientError::storage());
            }
            ProductSession::new(
                SecretString::from(record.session_token),
                record.device_id,
                SecretString::from(record.device_private_key),
                record.device_public_key,
                record.user_id,
            )
        }
        RECORD_VERSION => {
            let header: ProductSessionRecordV2Header =
                serde_json::from_str(raw).map_err(|_| ClientError::storage())?;
            if header.version != RECORD_VERSION {
                return Err(ClientError::storage());
            }
            match header.authority {
                AuthAuthority::Legacy => {
                    let record: LegacyProductSessionRecordV2 =
                        serde_json::from_str(raw).map_err(|_| ClientError::storage())?;
                    if record.version != RECORD_VERSION || record.authority != AuthAuthority::Legacy
                    {
                        return Err(ClientError::storage());
                    }
                    ProductSession::new(
                        SecretString::from(record.session_token),
                        record.device_id,
                        SecretString::from(record.device_private_key),
                        record.device_public_key,
                        record.user_id,
                    )
                }
                AuthAuthority::BetterAuth => {
                    let record: BetterAuthSessionRecordV2 =
                        serde_json::from_str(raw).map_err(|_| ClientError::storage())?;
                    if record.version != RECORD_VERSION
                        || record.authority != AuthAuthority::BetterAuth
                        || record.session_token.trim().is_empty()
                        || record.access_token.trim().is_empty()
                        || record.catalyst_user_id.trim().is_empty()
                    {
                        return Err(ClientError::storage());
                    }
                    ProductSession::from_native_session_v2(NativeSessionV2 {
                        authority: AuthAuthority::BetterAuth,
                        session_token: SecretString::from(record.session_token),
                        access_token: SecretString::from(record.access_token),
                        access_token_expires_at: record.access_token_expires_at,
                        catalyst_user_id: record.catalyst_user_id,
                    })
                }
            }
        }
        _ => Err(ClientError::storage()),
    }
}

fn save_session_record(session: &ProductSession) -> Result<String, ClientError> {
    match (
        session.authority,
        session.legacy.as_ref(),
        session.better_auth.as_ref(),
    ) {
        (AuthAuthority::Legacy, Some(legacy), None) => {
            serde_json::to_string(&BorrowedLegacyProductSessionRecordV2 {
                version: RECORD_VERSION,
                authority: AuthAuthority::Legacy,
                session_token: legacy.session_token.expose_secret(),
                device_id: &legacy.device_id,
                device_private_key: legacy.device_private_key.expose_secret(),
                device_public_key: &legacy.device_public_key,
                user_id: &legacy.user_id,
            })
        }
        (AuthAuthority::BetterAuth, None, Some(better)) => {
            serde_json::to_string(&BorrowedBetterAuthSessionRecordV2 {
                version: RECORD_VERSION,
                authority: AuthAuthority::BetterAuth,
                session_token: better.session_token.expose_secret(),
                access_token: better.access_token.expose_secret(),
                access_token_expires_at: better.access_token_expires_at,
                catalyst_user_id: &better.catalyst_user_id,
            })
        }
        _ => return Err(ClientError::invalid_session()),
    }
    .map_err(|_| ClientError::storage())
}

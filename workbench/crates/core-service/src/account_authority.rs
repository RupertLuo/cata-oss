use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use catalyst_protocol::{AccountAccessState, AccountStatusResponse};
use serde::{Deserialize, Serialize};
use thiserror::Error;

const ACCOUNT_AUTHORITY_SCHEMA: u32 = 1;
const MAX_ACCOUNT_AUTHORITY_BYTES: u64 = 64 * 1024;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum StoredProductAccountState {
    Active,
    InviteRequired,
    SignedOut,
    Expired,
    Revoked,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StoredAccountAuthority {
    schema: u32,
    epoch: u64,
    state: StoredProductAccountState,
    #[serde(skip_serializing_if = "Option::is_none")]
    account_id: Option<String>,
    verified_at_ms: i64,
}

impl StoredAccountAuthority {
    pub fn verified(
        epoch: u64,
        state: StoredProductAccountState,
        account_id: Option<String>,
        verified_at_ms: i64,
    ) -> Result<Self, AccountAuthorityError> {
        let authority = Self {
            schema: ACCOUNT_AUTHORITY_SCHEMA,
            epoch,
            state,
            account_id,
            verified_at_ms,
        };
        authority.validate()?;
        Ok(authority)
    }

    pub fn epoch(&self) -> u64 {
        self.epoch
    }

    pub fn state(&self) -> StoredProductAccountState {
        self.state
    }

    pub fn account_id(&self) -> Option<&str> {
        self.account_id.as_deref()
    }

    pub fn verified_at_ms(&self) -> i64 {
        self.verified_at_ms
    }

    pub fn from_live_status(
        epoch: u64,
        status: &AccountStatusResponse,
        verified_at_ms: i64,
    ) -> Result<Self, AccountAuthorityError> {
        let (state, account_id) = match (status.authenticated, status.access, status.user.as_ref())
        {
            (true, Some(AccountAccessState::Active), Some(user)) => {
                (StoredProductAccountState::Active, Some(user.id.clone()))
            }
            (true, Some(AccountAccessState::InviteRequired), user) => (
                StoredProductAccountState::InviteRequired,
                user.map(|user| user.id.clone()),
            ),
            (false, None, None) => (StoredProductAccountState::SignedOut, None),
            _ => return Err(AccountAuthorityError::InvalidLiveStatus),
        };
        Self::verified(epoch, state, account_id, verified_at_ms)
    }

    fn validate(&self) -> Result<(), AccountAuthorityError> {
        if self.schema != ACCOUNT_AUTHORITY_SCHEMA || self.verified_at_ms <= 0 {
            return Err(AccountAuthorityError::Invalid);
        }
        let account_id = self.account_id.as_deref();
        if account_id
            .is_some_and(|value| value.is_empty() || value.len() > 512 || value.contains('\0'))
        {
            return Err(AccountAuthorityError::Invalid);
        }
        match self.state {
            StoredProductAccountState::Active
            | StoredProductAccountState::Expired
            | StoredProductAccountState::Revoked
                if account_id.is_none() =>
            {
                return Err(AccountAuthorityError::Invalid);
            }
            StoredProductAccountState::SignedOut if account_id.is_some() => {
                return Err(AccountAuthorityError::Invalid);
            }
            _ => {}
        }
        Ok(())
    }
}

#[derive(Clone, Debug)]
pub struct AccountAuthorityStore {
    path: PathBuf,
}

impl AccountAuthorityStore {
    pub fn new(path: PathBuf) -> Self {
        Self { path }
    }

    pub fn load(&self) -> Result<Option<StoredAccountAuthority>, AccountAuthorityError> {
        match read_authority(&self.path) {
            Ok(authority) => Ok(Some(authority)),
            Err(AccountAuthorityError::Missing) => {
                let previous = previous_path(&self.path);
                match read_authority(&previous) {
                    Ok(authority) => Ok(Some(authority)),
                    Err(AccountAuthorityError::Missing) => Ok(None),
                    Err(error) => Err(error),
                }
            }
            Err(error) => Err(error),
        }
    }

    pub fn publish(&self, authority: &StoredAccountAuthority) -> Result<(), AccountAuthorityError> {
        authority.validate()?;
        let parent = self.path.parent().ok_or(AccountAuthorityError::Invalid)?;
        reject_directory_symlink(parent)?;
        reject_symlink_if_present(&self.path)?;
        let previous = previous_path(&self.path);
        reject_symlink_if_present(&previous)?;
        validate_existing_if_present(&self.path)?;
        validate_existing_if_present(&previous)?;

        let bytes = serde_json::to_vec(authority)?;
        if bytes.len() as u64 > MAX_ACCOUNT_AUTHORITY_BYTES {
            return Err(AccountAuthorityError::Invalid);
        }
        let temporary = temporary_path(&self.path);
        reject_symlink_if_present(&temporary)?;
        let mut file = private_create_new(&temporary)?;
        let write_result = (|| -> Result<(), AccountAuthorityError> {
            file.write_all(&bytes)?;
            file.write_all(b"\n")?;
            file.sync_all()?;
            Ok(())
        })();
        drop(file);
        if let Err(error) = write_result {
            let _ = fs::remove_file(&temporary);
            return Err(error);
        }

        let staged = read_authority(&temporary)?;
        if staged != *authority {
            let _ = fs::remove_file(&temporary);
            return Err(AccountAuthorityError::Invalid);
        }

        if self.path.exists() {
            if previous.exists() {
                fs::remove_file(&previous)?;
            }
            fs::rename(&self.path, &previous)?;
        }
        if let Err(error) = fs::rename(&temporary, &self.path) {
            if !self.path.exists() && previous.exists() {
                let _ = fs::rename(&previous, &self.path);
            }
            return Err(error.into());
        }
        sync_directory(parent)?;
        if read_authority(&self.path)? != *authority {
            return Err(AccountAuthorityError::Invalid);
        }
        Ok(())
    }
}

fn validate_existing_if_present(path: &Path) -> Result<(), AccountAuthorityError> {
    match read_authority(path) {
        Ok(_) | Err(AccountAuthorityError::Missing) => Ok(()),
        Err(error) => Err(error),
    }
}

fn read_authority(path: &Path) -> Result<StoredAccountAuthority, AccountAuthorityError> {
    reject_symlink_if_present(path)?;
    let file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(AccountAuthorityError::Missing);
        }
        Err(error) => return Err(error.into()),
    };
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.len() > MAX_ACCOUNT_AUTHORITY_BYTES {
        return Err(AccountAuthorityError::Invalid);
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(MAX_ACCOUNT_AUTHORITY_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_ACCOUNT_AUTHORITY_BYTES {
        return Err(AccountAuthorityError::Invalid);
    }
    let authority: StoredAccountAuthority = serde_json::from_slice(&bytes)?;
    authority.validate()?;
    Ok(authority)
}

fn previous_path(path: &Path) -> PathBuf {
    path.with_extension("json.previous")
}

fn temporary_path(path: &Path) -> PathBuf {
    path.with_extension(format!("json.{}.tmp", std::process::id()))
}

fn reject_directory_symlink(path: &Path) -> Result<(), AccountAuthorityError> {
    let metadata = fs::symlink_metadata(path)?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(AccountAuthorityError::UnsafePath);
    }
    Ok(())
}

fn reject_symlink_if_present(path: &Path) -> Result<(), AccountAuthorityError> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() => Err(AccountAuthorityError::UnsafePath),
        Ok(metadata) if !metadata.is_file() => Err(AccountAuthorityError::UnsafePath),
        Ok(_) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

fn private_create_new(path: &Path) -> Result<File, AccountAuthorityError> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    Ok(options.open(path)?)
}

fn sync_directory(_path: &Path) -> Result<(), AccountAuthorityError> {
    #[cfg(unix)]
    File::open(_path)?.sync_all()?;
    Ok(())
}

#[derive(Debug, Error)]
pub enum AccountAuthorityError {
    #[error("Product Account authority projection is missing")]
    Missing,
    #[error("Product Account authority projection is invalid")]
    Invalid,
    #[error("Product Account live status is not an authoritative supported state")]
    InvalidLiveStatus,
    #[error("Product Account authority projection path is unsafe")]
    UnsafePath,
    #[error("Product Account authority projection I/O failed")]
    Io(#[from] std::io::Error),
    #[error("Product Account authority projection JSON is invalid")]
    Json(#[from] serde_json::Error),
}

#[cfg(test)]
mod tests {
    use super::*;
    use catalyst_protocol::{AccountRoleSnapshot, AccountUserSnapshot};

    fn active(epoch: u64) -> StoredAccountAuthority {
        StoredAccountAuthority::verified(
            epoch,
            StoredProductAccountState::Active,
            Some("account-a".to_string()),
            1_700_000_000_000,
        )
        .unwrap()
    }

    #[test]
    fn publishes_last_known_good_projection_with_previous_generation() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("product-account-authority-v1.json");
        let store = AccountAuthorityStore::new(path.clone());

        store.publish(&active(4)).unwrap();
        store.publish(&active(5)).unwrap();

        let current = store.load().unwrap().unwrap();
        assert_eq!(current.epoch(), 5);
        assert_eq!(current.account_id(), Some("account-a"));
        assert_eq!(read_authority(&previous_path(&path)).unwrap().epoch(), 4);
    }

    #[test]
    fn corrupt_projection_is_fatal_and_is_not_overwritten() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("product-account-authority-v1.json");
        let store = AccountAuthorityStore::new(path.clone());
        store.publish(&active(4)).unwrap();
        fs::write(&path, b"corrupt").unwrap();

        assert!(matches!(store.load(), Err(AccountAuthorityError::Json(_))));
        assert!(matches!(
            store.publish(&active(5)),
            Err(AccountAuthorityError::Json(_))
        ));
        assert_eq!(fs::read(&path).unwrap(), b"corrupt");
    }

    #[test]
    fn invalid_projection_never_replaces_last_known_good() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("product-account-authority-v1.json");
        let store = AccountAuthorityStore::new(path);
        store.publish(&active(7)).unwrap();
        let invalid = StoredAccountAuthority {
            schema: ACCOUNT_AUTHORITY_SCHEMA,
            epoch: 8,
            state: StoredProductAccountState::Active,
            account_id: None,
            verified_at_ms: 1_700_000_000_001,
        };

        assert!(matches!(
            store.publish(&invalid),
            Err(AccountAuthorityError::Invalid)
        ));
        assert_eq!(store.load().unwrap().unwrap().epoch(), 7);
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_projection() {
        use std::os::unix::fs::symlink;

        let directory = tempfile::tempdir().unwrap();
        let target = directory.path().join("target.json");
        fs::write(&target, b"{}").unwrap();
        let path = directory.path().join("product-account-authority-v1.json");
        symlink(&target, &path).unwrap();
        let store = AccountAuthorityStore::new(path);

        assert!(matches!(
            store.load(),
            Err(AccountAuthorityError::UnsafePath)
        ));
        assert!(matches!(
            store.publish(&active(1)),
            Err(AccountAuthorityError::UnsafePath)
        ));
    }

    #[test]
    fn signed_out_projection_cannot_retain_an_account_identity() {
        assert!(matches!(
            StoredAccountAuthority::verified(
                2,
                StoredProductAccountState::SignedOut,
                Some("account-a".to_string()),
                1_700_000_000_000,
            ),
            Err(AccountAuthorityError::Invalid)
        ));
    }

    #[test]
    fn live_status_requires_identity_for_authenticated_states() {
        let status = AccountStatusResponse {
            authenticated: true,
            code: None,
            user: None,
            device_id: None,
            access: Some(AccountAccessState::Active),
            capabilities: Vec::new(),
        };

        assert!(matches!(
            StoredAccountAuthority::from_live_status(1, &status, 1_700_000_000_000),
            Err(AccountAuthorityError::InvalidLiveStatus)
        ));
    }

    #[test]
    fn live_invite_and_signed_out_states_are_persistable_without_profile_metadata() {
        let invite = AccountStatusResponse {
            authenticated: true,
            code: None,
            user: Some(AccountUserSnapshot {
                id: "account-a".to_string(),
                email: "private@example.com".to_string(),
                name: "Private".to_string(),
                role: AccountRoleSnapshot::User,
            }),
            device_id: Some("device-secret".to_string()),
            access: Some(AccountAccessState::InviteRequired),
            capabilities: vec!["private".to_string()],
        };
        let signed_out = AccountStatusResponse {
            authenticated: false,
            code: Some("AUTH_REQUIRED".to_string()),
            user: None,
            device_id: None,
            access: None,
            capabilities: Vec::new(),
        };

        let invite =
            StoredAccountAuthority::from_live_status(2, &invite, 1_700_000_000_000).unwrap();
        let signed_out =
            StoredAccountAuthority::from_live_status(3, &signed_out, 1_700_000_000_001).unwrap();

        assert_eq!(invite.state(), StoredProductAccountState::InviteRequired);
        assert_eq!(invite.account_id(), Some("account-a"));
        assert_eq!(signed_out.state(), StoredProductAccountState::SignedOut);
        assert_eq!(signed_out.account_id(), None);
        let serialized = serde_json::to_string(&invite).unwrap();
        assert!(!serialized.contains("private@example.com"));
        assert!(!serialized.contains("device-secret"));
        assert!(!serialized.contains("capabilities"));
    }

    #[test]
    fn invite_required_can_be_persisted_before_runtime_exposes_user_identity() {
        let status = AccountStatusResponse {
            authenticated: true,
            code: Some("INVITE_REQUIRED".to_string()),
            user: None,
            device_id: Some("device-a".to_string()),
            access: Some(AccountAccessState::InviteRequired),
            capabilities: Vec::new(),
        };

        let authority =
            StoredAccountAuthority::from_live_status(1, &status, 1_700_000_000_000).unwrap();
        assert_eq!(authority.state(), StoredProductAccountState::InviteRequired);
        assert_eq!(authority.account_id(), None);
    }
}

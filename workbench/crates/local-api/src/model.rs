use std::fmt;

use serde::Serialize;

use crate::API_VERSION;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ProductState {
    Starting,
    SignedOut,
    InviteRequired,
    Expired,
    Revoked,
    Switching,
    Ready,
    Degraded,
    Fatal,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BootstrapSnapshot {
    api_version: &'static str,
    service_instance_id: String,
    state: ProductState,
    private_protocol_version: u32,
}

impl BootstrapSnapshot {
    pub fn new(
        service_instance_id: impl Into<String>,
        state: ProductState,
        private_protocol_version: u32,
    ) -> Self {
        Self {
            api_version: API_VERSION,
            service_instance_id: service_instance_id.into(),
            state,
            private_protocol_version,
        }
    }

    pub fn private_protocol_version(&self) -> u32 {
        self.private_protocol_version
    }

    pub fn service_instance_id(&self) -> &str {
        &self.service_instance_id
    }
}

#[derive(Clone, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountSnapshot {
    authenticated: bool,
    access: &'static str,
    account_epoch: u64,
    authority_source: AccountAuthoritySource,
    #[serde(skip_serializing_if = "Option::is_none")]
    account_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    user: Option<AccountUserResource>,
    capabilities: Vec<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum AccountAuthoritySource {
    Live,
    LastKnownGood,
}

impl fmt::Debug for AccountSnapshot {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AccountSnapshot")
            .field("authenticated", &self.authenticated)
            .field("access", &self.access)
            .field("account_epoch", &self.account_epoch)
            .field("authority_source", &self.authority_source)
            .field("user", &self.user.as_ref().map(|_| "[REDACTED]"))
            .field("capability_count", &self.capabilities.len())
            .finish()
    }
}

impl AccountSnapshot {
    pub fn signed_out() -> Self {
        Self {
            authenticated: false,
            access: "signedOut",
            account_epoch: 0,
            authority_source: AccountAuthoritySource::Live,
            account_id: None,
            user: None,
            capabilities: Vec::new(),
        }
    }

    pub fn invite_required() -> Self {
        Self {
            authenticated: true,
            access: "inviteRequired",
            account_epoch: 0,
            authority_source: AccountAuthoritySource::Live,
            account_id: None,
            user: None,
            capabilities: Vec::new(),
        }
    }

    pub fn expired(account_id: impl Into<String>) -> Self {
        Self {
            authenticated: false,
            access: "expired",
            account_epoch: 0,
            authority_source: AccountAuthoritySource::Live,
            account_id: Some(account_id.into()),
            user: None,
            capabilities: Vec::new(),
        }
    }

    pub fn revoked(account_id: impl Into<String>) -> Self {
        Self {
            authenticated: false,
            access: "revoked",
            account_epoch: 0,
            authority_source: AccountAuthoritySource::Live,
            account_id: Some(account_id.into()),
            user: None,
            capabilities: Vec::new(),
        }
    }

    pub fn switching(account_id: Option<String>) -> Self {
        Self {
            authenticated: false,
            access: "switching",
            account_epoch: 0,
            authority_source: AccountAuthoritySource::Live,
            account_id,
            user: None,
            capabilities: Vec::new(),
        }
    }

    pub fn active() -> Self {
        Self {
            authenticated: true,
            access: "active",
            account_epoch: 0,
            authority_source: AccountAuthoritySource::Live,
            account_id: None,
            user: None,
            capabilities: Vec::new(),
        }
    }

    pub fn active_account(account_id: impl Into<String>) -> Self {
        Self {
            authenticated: true,
            access: "active",
            account_epoch: 0,
            authority_source: AccountAuthoritySource::Live,
            account_id: Some(account_id.into()),
            user: None,
            capabilities: Vec::new(),
        }
    }

    pub fn active_user(user: AccountUserResource, capabilities: Vec<String>) -> Self {
        let account_id = user.id.clone();
        Self {
            authenticated: true,
            access: "active",
            account_epoch: 0,
            authority_source: AccountAuthoritySource::Live,
            account_id: Some(account_id),
            user: Some(user),
            capabilities,
        }
    }

    pub fn with_authority(
        mut self,
        account_epoch: u64,
        authority_source: AccountAuthoritySource,
    ) -> Self {
        self.account_epoch = account_epoch;
        self.authority_source = authority_source;
        self
    }

    pub fn account_epoch(&self) -> u64 {
        self.account_epoch
    }

    pub fn authority_source(&self) -> AccountAuthoritySource {
        self.authority_source
    }

    pub fn account_id(&self) -> Option<&str> {
        self.account_id.as_deref()
    }

    pub fn has_capability(&self, capability: &str) -> bool {
        self.capabilities.iter().any(|value| value == capability)
    }

    pub(crate) fn has_same_authority(&self, other: &Self) -> bool {
        self.account_epoch == other.account_epoch
            && self.authority_source == other.authority_source
            && self.authenticated == other.authenticated
            && self.access == other.access
            && self.account_id == other.account_id
    }

    pub(crate) fn active_account_id(&self) -> Option<&str> {
        (self.product_state() == ProductState::Ready)
            .then_some(self.account_id.as_deref())
            .flatten()
            .filter(|id| !id.is_empty() && id.len() <= 512 && !id.contains('\0'))
    }

    pub fn product_state(&self) -> ProductState {
        match (self.authenticated, self.access) {
            (true, "active") => ProductState::Ready,
            (true, "inviteRequired") => ProductState::InviteRequired,
            (false, "expired") => ProductState::Expired,
            (false, "revoked") => ProductState::Revoked,
            (false, "switching") => ProductState::Switching,
            _ => ProductState::SignedOut,
        }
    }
}

#[derive(Clone, Eq, PartialEq, Serialize)]
pub struct AccountUserResource {
    pub id: String,
    pub email: String,
    pub name: String,
    pub role: String,
}

impl fmt::Debug for AccountUserResource {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AccountUserResource")
            .field("id", &"[REDACTED]")
            .field("email", &"[REDACTED]")
            .field("name", &"[REDACTED]")
            .field("role", &self.role)
            .finish()
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeSnapshot {
    status: &'static str,
    private_protocol_version: u32,
}

impl RuntimeSnapshot {
    pub fn ready(private_protocol_version: u32) -> Self {
        Self {
            status: "ready",
            private_protocol_version,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProductSnapshot {
    revision: u64,
    state: ProductState,
    account: AccountSnapshot,
    runtime: RuntimeSnapshot,
}

impl ProductSnapshot {
    pub fn new(
        revision: u64,
        state: ProductState,
        account: AccountSnapshot,
        runtime: RuntimeSnapshot,
    ) -> Self {
        Self {
            revision,
            state,
            account,
            runtime,
        }
    }

    pub fn revision(&self) -> u64 {
        self.revision
    }

    pub fn account(&self) -> AccountSnapshot {
        self.account.clone()
    }

    pub fn account_epoch(&self) -> u64 {
        self.account.account_epoch()
    }

    pub(crate) fn has_same_account_authority(&self, other: &Self) -> bool {
        self.account.has_same_authority(&other.account)
    }

    pub(crate) fn account_is_active(&self) -> bool {
        self.state == ProductState::Ready && self.account.product_state() == ProductState::Ready
    }

    pub(crate) fn active_account_id(&self) -> Option<&str> {
        (self.state == ProductState::Ready)
            .then(|| self.account.active_account_id())
            .flatten()
    }

    pub fn state(&self) -> ProductState {
        self.state
    }

    pub fn with_account(
        &self,
        revision: u64,
        state: ProductState,
        account: AccountSnapshot,
    ) -> Self {
        Self {
            revision,
            state,
            account,
            runtime: self.runtime.clone(),
        }
    }

    pub fn with_state(&self, revision: u64, state: ProductState) -> Self {
        Self {
            revision,
            state,
            account: self.account.clone(),
            runtime: self.runtime.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{AccountSnapshot, ProductSnapshot, ProductState, RuntimeSnapshot};

    #[test]
    fn degraded_account_keeps_opaque_identity_without_becoming_active() {
        let snapshot = ProductSnapshot::new(
            1,
            ProductState::Degraded,
            AccountSnapshot::active_account("account-a"),
            RuntimeSnapshot::ready(36),
        );

        assert!(!snapshot.account_is_active());
        assert_eq!(snapshot.active_account_id(), None);
        let value = serde_json::to_value(snapshot).unwrap();
        assert_eq!(value["account"]["accountId"], "account-a");
        assert!(value["account"].get("user").is_none());
        assert_eq!(value["account"]["capabilities"], serde_json::json!([]));
    }
}

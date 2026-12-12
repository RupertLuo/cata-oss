//! Shared remote client state and construction. Business endpoint families live in sibling gateways.
//! All gateways use this same session store and authority-aware HTTP transport.
mod authentication_gateway;
mod better_auth_wire;
mod http_transport;
mod runtime_authorization_gateway;
mod update_gateway;
mod usage_gateway;

use crate::device::DeviceMaterial;
use crate::{ClientError, ProductSessionStore};
use catalyst_auth_protocol::{AccessState, UserSummary};
use http_transport::validate_base_url;
use serde::Serialize;
use std::collections::BTreeSet;
use std::fmt;
use std::sync::{Arc, Mutex};
use url::Url;

const BETTER_AUTH_BASE_URL: &str = "https://auth.wisetokenai.com/";

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VerifiedSession {
    pub user: UserSummary,
    pub device_id: String,
    pub access: AccessState,
    pub capabilities: BTreeSet<String>,
}

#[derive(Clone, Eq, PartialEq)]
pub struct VerifiedAccountStatus {
    pub user: UserSummary,
    pub device_id: Option<String>,
    pub access: AccessState,
    pub capabilities: BTreeSet<String>,
}

impl fmt::Debug for VerifiedAccountStatus {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("VerifiedAccountStatus")
            .field("user", &"[REDACTED]")
            .field("device_id", &self.device_id.as_ref().map(|_| "[REDACTED]"))
            .field("access", &self.access)
            .field("capabilities", &"[REDACTED]")
            .finish()
    }
}

impl From<VerifiedSession> for VerifiedAccountStatus {
    fn from(session: VerifiedSession) -> Self {
        Self {
            user: session.user,
            device_id: Some(session.device_id),
            access: session.access,
            capabilities: session.capabilities,
        }
    }
}

#[derive(Clone)]
pub struct CatalystAuthClient {
    base_url: Url,
    better_auth_base_url: Url,
    http: reqwest::Client,
    store: ProductSessionStore,
    pending_device: Arc<Mutex<Option<DeviceMaterial>>>,
}

impl CatalystAuthClient {
    pub fn new(
        base_url: Url,
        http: reqwest::Client,
        store: ProductSessionStore,
    ) -> Result<Self, ClientError> {
        validate_base_url(&base_url)?;
        let better_auth_base_url =
            Url::parse(BETTER_AUTH_BASE_URL).map_err(|_| ClientError::invalid_base_url())?;
        Self::new_with_better_auth_base(base_url, better_auth_base_url, http, store)
    }

    pub fn new_with_better_auth_base(
        base_url: Url,
        better_auth_base_url: Url,
        http: reqwest::Client,
        store: ProductSessionStore,
    ) -> Result<Self, ClientError> {
        validate_base_url(&base_url)?;
        validate_base_url(&better_auth_base_url)?;
        Ok(Self {
            base_url,
            better_auth_base_url,
            http,
            store,
            pending_device: Arc::new(Mutex::new(None)),
        })
    }

    pub fn session_store(&self) -> &ProductSessionStore {
        &self.store
    }
}

impl fmt::Debug for CatalystAuthClient {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("CatalystAuthClient")
            .field("base_url", &self.base_url)
            .finish_non_exhaustive()
    }
}

#[derive(Serialize)]
struct EmptyBody {}

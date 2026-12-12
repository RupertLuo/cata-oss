use std::sync::{Arc, Mutex, Weak};

use thiserror::Error;

const LOGIN_LEASE_MS: i64 = 15 * 60 * 1_000;

pub trait FollowedCompaniesRuntime: Send + Sync {
    fn now_ms(&self) -> Result<i64, FollowedCompaniesRuntimeError>;
    fn next_id(&self, prefix: &str) -> Result<String, FollowedCompaniesRuntimeError>;
}

#[derive(Clone, Copy, Debug, Eq, Error, PartialEq)]
#[error("followed companies runtime is unavailable")]
pub struct FollowedCompaniesRuntimeError;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum QccOperationKind {
    LoginStatus,
    InteractiveLogin,
    Search,
    Confirmation,
    Update,
}

#[derive(Clone)]
pub struct QccOperationGate {
    inner: Arc<Mutex<GateState>>,
    runtime: Arc<dyn FollowedCompaniesRuntime>,
}

impl QccOperationGate {
    pub fn new(runtime: Arc<dyn FollowedCompaniesRuntime>) -> Self {
        Self {
            inner: Arc::new(Mutex::new(GateState::default())),
            runtime,
        }
    }

    pub fn acquire_interactive_login(&self) -> Result<QccOperationLease, GateError> {
        self.acquire(QccOperationKind::InteractiveLogin, Some(LOGIN_LEASE_MS))
    }

    pub fn acquire_login_status(&self) -> Result<QccOperationLease, GateError> {
        self.acquire(QccOperationKind::LoginStatus, None)
    }

    pub fn acquire_search(&self) -> Result<QccOperationLease, GateError> {
        self.acquire(QccOperationKind::Search, None)
    }

    pub fn acquire_confirmation(&self) -> Result<QccOperationLease, GateError> {
        self.acquire(QccOperationKind::Confirmation, None)
    }

    pub fn acquire_update(&self) -> Result<QccOperationLease, GateError> {
        self.acquire(QccOperationKind::Update, None)
    }

    fn acquire(
        &self,
        kind: QccOperationKind,
        ttl_ms: Option<i64>,
    ) -> Result<QccOperationLease, GateError> {
        let now_ms = self.runtime.now_ms().map_err(|_| GateError::Clock)?;
        if now_ms < 0 {
            return Err(GateError::Clock);
        }
        let mut state = self.inner.lock().map_err(|_| GateError::Unavailable)?;
        state.clear_if_expired(now_ms);
        if state.active.is_some() {
            return Err(GateError::InUse);
        }
        state.next_token = state
            .next_token
            .checked_add(1)
            .ok_or(GateError::Unavailable)?;
        let token = state.next_token;
        let expires_at_ms = ttl_ms
            .map(|ttl| now_ms.checked_add(ttl).ok_or(GateError::Clock))
            .transpose()?;
        state.active = Some(ActiveOperation {
            token,
            kind,
            expires_at_ms,
        });
        Ok(QccOperationLease {
            inner: Arc::downgrade(&self.inner),
            runtime: Arc::clone(&self.runtime),
            token,
            kind,
        })
    }
}

pub struct QccOperationLease {
    inner: Weak<Mutex<GateState>>,
    runtime: Arc<dyn FollowedCompaniesRuntime>,
    token: u64,
    kind: QccOperationKind,
}

impl QccOperationLease {
    pub fn kind(&self) -> QccOperationKind {
        self.kind
    }

    pub fn is_active(&self) -> bool {
        let Ok(now_ms) = self.runtime.now_ms() else {
            return false;
        };
        if now_ms < 0 {
            return false;
        }
        let Some(inner) = self.inner.upgrade() else {
            return false;
        };
        let Ok(mut state) = inner.lock() else {
            return false;
        };
        state.clear_if_expired(now_ms);
        state
            .active
            .as_ref()
            .is_some_and(|active| active.token == self.token && active.kind == self.kind)
    }

    pub fn release(&self) {
        let Some(inner) = self.inner.upgrade() else {
            return;
        };
        let Ok(mut state) = inner.lock() else {
            return;
        };
        if state
            .active
            .as_ref()
            .is_some_and(|active| active.token == self.token)
        {
            state.active = None;
        }
    }
}

impl Drop for QccOperationLease {
    fn drop(&mut self) {
        self.release();
    }
}

#[derive(Default)]
struct GateState {
    next_token: u64,
    active: Option<ActiveOperation>,
}

impl GateState {
    fn clear_if_expired(&mut self, now_ms: i64) {
        if self
            .active
            .as_ref()
            .and_then(|active| active.expires_at_ms)
            .is_some_and(|expires_at_ms| now_ms >= expires_at_ms)
        {
            self.active = None;
        }
    }
}

struct ActiveOperation {
    token: u64,
    kind: QccOperationKind,
    expires_at_ms: Option<i64>,
}

#[derive(Clone, Copy, Debug, Eq, Error, PartialEq)]
pub enum GateError {
    #[error("qcc session is in use")]
    InUse,
    #[error("qcc operation clock is unavailable")]
    Clock,
    #[error("qcc operation gate is unavailable")]
    Unavailable,
}
